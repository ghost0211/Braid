import {
  BOT_EMPTY_MEMORY_REVISION,
  type BotProfile,
  type BotRun,
  type BotSaveInput,
  type BotSummary,
} from "@braid/protocol-ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMockApi } from "../lib/ipc/mock";
import {
  computeRunSummaryFingerprint,
  EMPTY_COMPOSER_DRAFT,
  EXITED_RUN_SUMMARY_FINGERPRINT,
  isCachedRunStale,
  parseBotError,
  selectActiveBotCount,
  selectActiveBotTaskIds,
  selectAuthoritativeRunFingerprint,
  selectBotOnlyPendingActions,
  selectBotRuntimeSummary,
  selectEnabledBotCount,
  selectHasActiveBotRuns,
  selectIsRunDetailStale,
  selectIsRunDetailStaleRejected,
  selectPendingActions,
  selectRetryableStaleRunDetailIds,
  selectRunSummaryFingerprint,
  selectStaleRunDetailIds,
  selectTotalPendingCount,
  useBotsStore,
  utf8ByteLength,
} from "./bots";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBotInput(overrides?: Partial<BotSaveInput>): BotSaveInput {
  return {
    id: null,
    expectedRevision: null,
    name: "Inspector Alpha",
    avatar: "clipboardCheck",
    purpose: "Check handoff docs and test evidence",
    rules: "Never edit STATUS.md",
    workspaceId: "ws-braid",
    coordinator: {
      key: "coordinator",
      label: "Coordinator",
      provider: "agy",
      model: "gemini-4-neon",
      effort: "high",
    },
    workers: [
      {
        key: "reviewer",
        label: "Reviewer",
        provider: "codex",
        model: "gpt-5.3-codex",
        effort: "high",
      },
      {
        key: "tester",
        label: "Tester",
        provider: "mock",
        model: "mock-fast",
        effort: "medium",
      },
    ],
    limits: {
      maxWorkers: 3,
      maxParallel: 2,
      timeoutMinutes: 30,
      dailySteps: 20,
      dailyTokens: null,
    },
    enabled: true,
    archived: false,
    ...overrides,
  };
}

describe("useBotsStore", () => {
  beforeEach(() => {
    useBotsStore.getState().setApi(null);
    useBotsStore.getState().reset();
  });

  afterEach(() => {
    useBotsStore.getState().setApi(null);
    useBotsStore.getState().reset();
    vi.restoreAllMocks();
  });

  test("deduplicates concurrent refreshSummaries calls, discards out-of-order stale responses, and never calls botMemoryGet", async () => {
    const mock = createMockApi({ bots: { seedDefault: true } });
    const memSpy = vi.spyOn(mock, "botMemoryGet");

    const firstDeferred = createDeferred<BotSummary[]>();
    const secondDeferred = createDeferred<BotSummary[]>();
    let callCount = 0;

    const listSpy = vi.spyOn(mock, "botList").mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) return firstDeferred.promise;
      if (callCount === 2) return secondDeferred.promise;
      return Promise.resolve([]);
    });

    useBotsStore.getState().setApi(mock);

    // Concurrent calls with identical includeArchived coalesce into 1 IPC call.
    const p1 = useBotsStore.getState().refreshSummaries(false);
    const p2 = useBotsStore.getState().refreshSummaries(false);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Trigger a newer call with includeArchived = true while p1/p2 are still inflight.
    const p3 = useBotsStore.getState().loadSummaries(true);
    expect(listSpy).toHaveBeenCalledTimes(2);

    const freshSummary: BotSummary = {
      id: "bot-fresh",
      revision: 3,
      name: "Fresh Bot",
      avatar: "bot",
      purpose: "Fresh",
      workspaceId: "ws-braid",
      workspaceName: "Braid",
      workspaceMissing: false,
      coordinatorProvider: "agy",
      workerCount: 1,
      enabled: true,
      archived: true,
      memoryRevision: BOT_EMPTY_MEMORY_REVISION,
      pendingCount: 0,
      pendingActions: [],
      activeTaskIds: [],
      dailyUsage: {
        utcDay: "2026-12-29",
        resetsAt: 1_800_000_000_000,
        stepsUsed: 0,
        stepsLimit: 20,
        tokensUsed: 0,
        tokenCompleteness: "complete",
      },
      createdAt: 1000,
      updatedAt: 2000,
    };
    const staleSummary: BotSummary = {
      ...freshSummary,
      id: "bot-stale",
      revision: 1,
      name: "Stale Bot",
      archived: false,
    };

    // Newer call resolves FIRST.
    secondDeferred.resolve([freshSummary]);
    await p3;
    expect(useBotsStore.getState().summaries.map((s) => s.id)).toEqual([
      "bot-fresh",
    ]);

    // Older call resolves LATER -> must be discarded!
    firstDeferred.resolve([staleSummary]);
    await Promise.all([p1, p2]);
    expect(useBotsStore.getState().summaries.map((s) => s.id)).toEqual([
      "bot-fresh",
    ]);
    expect(memSpy).not.toHaveBeenCalled();
  });

  test("rapidly switching bots discards stale bot detail/runs without clobbering active selection or lower revisions", async () => {
    const mock = createMockApi({ bots: { seedDefault: false } });
    const botA = await mock.botSave(makeBotInput({ name: "Bot A" }));
    const botB = await mock.botSave(makeBotInput({ name: "Bot B" }));
    const runA = await mock.botRunStart({
      botId: botA.id,
      requestId: "req-a",
      mode: "answer",
      goal: "Run on A",
      expectedProfileRevision: botA.revision,
      expectedMemoryRevision: botA.memoryRevision,
    });
    const runB = await mock.botRunStart({
      botId: botB.id,
      requestId: "req-b",
      mode: "answer",
      goal: "Run on B",
      expectedProfileRevision: botB.revision,
      expectedMemoryRevision: botB.memoryRevision,
    });

    const origRunList = mock.botRunList.bind(mock);
    const runListADeferred =
      createDeferred<Awaited<ReturnType<typeof origRunList>>>();
    vi.spyOn(mock, "botRunList").mockImplementation((botId, cursor, limit) => {
      if (botId === botA.id) return runListADeferred.promise;
      return origRunList(botId, cursor, limit);
    });

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    // Select Bot A -> kick off slow runs load, then immediately switch to Bot B.
    useBotsStore.getState().selectBot(botA.id);
    const loadAPromise = useBotsStore.getState().loadRuns(botA.id, true);

    useBotsStore.getState().selectBot(botB.id);
    await useBotsStore.getState().loadRuns(botB.id, true);

    expect(useBotsStore.getState().selectedBotId).toBe(botB.id);
    expect(useBotsStore.getState().selectedRunId).toBe(runB.id);

    // Now Bot A's slower response arrives -> must NOT overwrite selectedBotId or selectedRunId!
    runListADeferred.resolve(await origRunList(botA.id, null, null));
    await loadAPromise;

    expect(useBotsStore.getState().selectedBotId).toBe(botB.id);
    expect(useBotsStore.getState().selectedRunId).toBe(runB.id);
    expect(useBotsStore.getState().runsPagesByBot[botA.id]?.items[0]?.id).toBe(
      runA.id,
    );

    // Lower revision profile response is ignored if newer revision is already cached.
    const updatedB = await mock.botSave(
      makeBotInput({
        id: botB.id,
        expectedRevision: botB.revision,
        name: "Bot B v2",
      }),
    );
    const origBotGet = mock.botGet.bind(mock);
    const staleProfileDef = createDeferred<BotProfile>();
    let getCount = 0;
    vi.spyOn(mock, "botGet").mockImplementation((id) => {
      if (id === botB.id) {
        getCount += 1;
        if (getCount === 1) return staleProfileDef.promise;
        return Promise.resolve(updatedB);
      }
      return origBotGet(id);
    });

    const slowGet = useBotsStore.getState().loadBotDetail(botB.id);
    const fastGet = useBotsStore.getState().loadBotDetail(botB.id);
    await fastGet;
    expect(useBotsStore.getState().profilesById[botB.id]?.revision).toBe(2);

    staleProfileDef.resolve({ ...botB, revision: 1, name: "Stale Bot B v1" });
    await slowGet;
    expect(useBotsStore.getState().profilesById[botB.id]?.revision).toBe(2);
    expect(useBotsStore.getState().profilesById[botB.id]?.name).toBe(
      "Bot B v2",
    );
  });

  test("isolates drafts per bot and preserves requestId across timeout retries", async () => {
    const mock = createMockApi({ bots: { seedDefault: false } });
    const botA = await mock.botSave(makeBotInput({ name: "Bot A" }));
    const botB = await mock.botSave(makeBotInput({ name: "Bot B" }));

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    useBotsStore
      .getState()
      .setDraft(botA.id, { goal: "Goal only for A", mode: "answer" });
    expect(useBotsStore.getState().draftsByBot[botB.id]).toBeUndefined();
    expect(
      (useBotsStore.getState().draftsByBot[botB.id] ?? EMPTY_COMPOSER_DRAFT)
        .goal,
    ).toBe("");

    // First startRun fails with a timeout -> draft goal AND requestId are preserved.
    const origStart = mock.botRunStart.bind(mock);
    const seenRequestIds: string[] = [];
    let attempt = 0;
    vi.spyOn(mock, "botRunStart").mockImplementation((input) => {
      seenRequestIds.push(input.requestId);
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(new Error("Request timed out after 15000ms"));
      }
      return origStart(input);
    });

    await expect(
      useBotsStore.getState().startRun(botA.id, "answer", "Goal only for A"),
    ).rejects.toThrow(/timed out/i);

    const draftAfterTimeout = useBotsStore.getState().draftsByBot[botA.id];
    expect(draftAfterTimeout?.goal).toBe("Goal only for A");
    expect(draftAfterTimeout?.pendingRequestId).toBe(seenRequestIds[0]);
    expect(draftAfterTimeout?.error?.isTimeout).toBe(true);

    // Retrying with same goal/mode reuses the EXACT same requestId.
    const created = await useBotsStore
      .getState()
      .startRun(botA.id, "answer", "Goal only for A");
    expect(seenRequestIds).toHaveLength(2);
    expect(seenRequestIds[1]).toBe(seenRequestIds[0]);
    expect(created.requestId).toBe(seenRequestIds[0]);
    expect(useBotsStore.getState().draftsByBot[botA.id]?.goal).toBe("");
    expect(
      useBotsStore.getState().draftsByBot[botA.id]?.pendingRequestId,
    ).toBeNull();
  });

  test("prevents duplicate plan confirmation on rapid double-click and surfaces stale revision errors", async () => {
    const mock = createMockApi({ bots: { seedDefault: false } });
    const bot = await mock.botSave(makeBotInput());
    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    const planned = await useBotsStore
      .getState()
      .startRun(bot.id, "plan", "Split verification");
    expect(planned.status).toBe("awaitingPlan");
    expect(planned.steps).toHaveLength(1);

    const origConfirm = mock.botPlanConfirm.bind(mock);
    const deferred = createDeferred<BotRun>();
    const confirmSpy = vi
      .spyOn(mock, "botPlanConfirm")
      .mockImplementationOnce(() => deferred.promise)
      .mockImplementation(origConfirm);

    const items = (planned.plan?.items ?? []).map((item) => ({
      id: item.id,
      title: item.title,
      targetKey: item.targetKey,
      prompt: item.prompt,
    }));

    // Double-click synchronously -> strictly ONE IPC call!
    const click1 = useBotsStore
      .getState()
      .confirmPlan(planned.id, planned.revision, items);
    const click2 = useBotsStore
      .getState()
      .confirmPlan(planned.id, planned.revision, items);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(useBotsStore.getState().confirmingRunIds[planned.id]).toBe(true);

    const settled = await origConfirm({
      runId: planned.id,
      expectedRevision: planned.revision,
      items,
    });
    deferred.resolve(settled);

    const [r1, r2] = await Promise.all([click1, click2]);
    expect(r1.id).toBe(r2.id);
    expect(
      useBotsStore.getState().confirmingRunIds[planned.id],
    ).toBeUndefined();

    // Test stale revision conflict error parsing on a second plan run.
    const planned2 = await useBotsStore
      .getState()
      .startRun(bot.id, "plan", "Second split");
    const items2 = (planned2.plan?.items ?? []).map((item) => ({
      id: item.id,
      title: item.title,
      targetKey: item.targetKey,
      prompt: item.prompt,
    }));
    await expect(
      useBotsStore
        .getState()
        .confirmPlan(planned2.id, planned2.revision - 1, items2),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      useBotsStore.getState().runActionErrorById[planned2.id]?.reasonCode,
    ).toBe("revisionMismatch");
  });

  test("lazy-loads memory, preserves draft on conflict, supports appendToMemoryDraft without auto-saving, and paginates runs", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const bot = await mock.botSave(makeBotInput());
    const memGetSpy = vi.spyOn(mock, "botMemoryGet");
    const memSaveSpy = vi.spyOn(mock, "botMemorySave");

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();
    useBotsStore.getState().selectBot(bot.id);
    await useBotsStore.getState().loadBotDetail(bot.id);
    await useBotsStore.getState().loadRuns(bot.id, true);

    // Never loads memory until explicitly requested.
    expect(memGetSpy).toHaveBeenCalledTimes(0);

    // Appending a result excerpt before memory loads does NOT auto-save and combines on loadMemory.
    useBotsStore.getState().appendToMemoryDraft(bot.id, "Lesson from run 1");
    expect(memSaveSpy).toHaveBeenCalledTimes(0);

    await mock.botMemorySave({
      botId: bot.id,
      markdown: "Existing rule",
      expectedRevision: BOT_EMPTY_MEMORY_REVISION,
    });
    memSaveSpy.mockClear();

    const loaded = await useBotsStore.getState().loadMemory(bot.id);
    expect(memGetSpy).toHaveBeenCalledTimes(1);
    expect(loaded?.markdown).toBe("Existing rule");
    expect(useBotsStore.getState().memoryDraftByBot[bot.id]).toBe(
      "Existing rule\n\nLesson from run 1\n",
    );
    expect(memSaveSpy).toHaveBeenCalledTimes(0);

    // External edit creates a conflict -> user draft must be preserved!
    const ext = await mock.botMemorySave({
      botId: bot.id,
      markdown: "External edit on disk",
      expectedRevision: loaded?.revision as string,
    });
    await expect(
      useBotsStore
        .getState()
        .saveMemory(bot.id, "My local conflict draft", loaded?.revision),
    ).rejects.toMatchObject({ code: "conflict" });

    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(true);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      loaded?.revision,
    );
    expect(useBotsStore.getState().memoryDraftByBot[bot.id]).toBe(
      "My local conflict draft",
    );

    // Reload latest while preserving draft -> loads server preview, keeps original base revision & user draft.
    const reloaded = await useBotsStore
      .getState()
      .loadMemory(bot.id, { preserveDraft: true });
    expect(reloaded?.markdown).toBe("External edit on disk");
    expect(useBotsStore.getState().memoryDraftByBot[bot.id]).toBe(
      "My local conflict draft",
    );
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      loaded?.revision,
    );
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(true);

    // Ordinary saveMemory without explicit overwrite confirmation MUST remain blocked!
    await expect(
      useBotsStore.getState().saveMemory(bot.id, "Merged draft"),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe(
      "External edit on disk",
    );

    // Explicit overwrite confirmation uses the refreshed revision and succeeds.
    const saved = await useBotsStore
      .getState()
      .saveMemory(bot.id, "Merged draft", ext.revision, {
        allowOverwriteConflict: true,
      });
    expect(saved.markdown).toBe("Merged draft");
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      saved.revision,
    );

    // Pagination check: create 3 runs and page with limit=2.
    await useBotsStore.getState().startRun(bot.id, "answer", "Run 1");
    await useBotsStore.getState().startRun(bot.id, "answer", "Run 2");
    await useBotsStore.getState().startRun(bot.id, "answer", "Run 3");

    const p1 = await useBotsStore.getState().loadRuns(bot.id, true, 2);
    expect(p1?.items).toHaveLength(2);
    expect(p1?.hasMore).toBe(true);
    const p2 = await useBotsStore.getState().loadMoreRuns(bot.id, 2);
    expect(p2?.items).toHaveLength(1);
    expect(p2?.hasMore).toBe(false);
    expect(useBotsStore.getState().runsPagesByBot[bot.id]?.items).toHaveLength(
      3,
    );
  });

  test("exposes accurate WP-160 selectors, stopAll behavior, and UTF-8 / error helpers", async () => {
    const mock = createMockApi({ bots: { seedDefault: false } });
    const botA = await mock.botSave(makeBotInput({ name: "Bot A" }));
    const botB = await mock.botSave(makeBotInput({ name: "Bot B" }));

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    expect(selectEnabledBotCount(useBotsStore.getState())).toBe(2);
    expect(selectActiveBotCount(useBotsStore.getState())).toBe(0);
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);

    // Bot A -> awaitingPlan (planConfirm pending)
    const runA = await useBotsStore
      .getState()
      .startRun(botA.id, "plan", "Plan A");
    // Bot B -> executing with approval + question
    const planB = await useBotsStore
      .getState()
      .startRun(botB.id, "plan", "[mock:approval-and-question] Plan B");
    await useBotsStore.getState().confirmPlan(
      planB.id,
      planB.revision,
      (planB.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    await useBotsStore.getState().refreshSummaries();

    const state = useBotsStore.getState();
    expect(selectActiveBotCount(state)).toBe(2);
    expect(selectHasActiveBotRuns(state)).toBe(true);
    expect(selectTotalPendingCount(state)).toBe(3); // 1 planConfirm + 1 approval + 1 question
    expect(selectPendingActions(state)).toHaveLength(3);
    expect(selectBotOnlyPendingActions(state)).toHaveLength(1);
    expect(selectBotOnlyPendingActions(state)[0].kind).toBe("planConfirm");
    expect(selectActiveBotTaskIds(state).length).toBeGreaterThanOrEqual(2);

    const runtimeA = selectBotRuntimeSummary(state, botA.id);
    expect(runtimeA).toMatchObject({
      isActive: true,
      status: "awaitingPlan",
      pendingCount: 1,
      pendingKind: "planConfirm",
      enabled: true,
      archived: false,
    });

    // stopAll cancels active Bot runs without touching ordinary user task-running.
    const ordinaryBefore = await mock.taskGet("task-running");
    expect(ordinaryBefore.status).toBe("running");

    const report = await useBotsStore.getState().stopAll();
    expect(report.requestedCount).toBe(2);
    expect(report.unverifiedCount).toBe(0);
    expect((await mock.taskGet("task-running")).status).toBe("running");

    await useBotsStore.getState().refreshSummaries();
    expect(selectActiveBotCount(useBotsStore.getState())).toBe(0);
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);
    expect(useBotsStore.getState().runsById[runA.id]?.status).toBe("cancelled");

    // Utility checks
    expect(utf8ByteLength("中文")).toBe(6);
    expect(
      parseBotError({ code: "conflict", message: "[secretDetected] blocked" }),
    ).toMatchObject({
      code: "conflict",
      reasonCode: "secretDetected",
      isTimeout: false,
    });
  });

  test("BUG-01 & BUG-08b: syncActiveAndStaleRunDetails syncs async transitions regardless of selection and clears stale active runs so polling stops", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mock.botSave(makeBotInput({ name: "Async Bot" }));

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();
    await useBotsStore.getState().loadRuns(bot.id, true);
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);

    // Start async plan + async exec without selecting the Bot or Run in store.
    const started = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Async store sync",
      );
    expect(started.status).toBe("planning");
    // Optimistic summary update immediately reports active so sync controller arms polling.
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(true);
    expect(useBotsStore.getState().selectedBotId).toBeNull();
    expect(useBotsStore.getState().selectedRunId).toBeNull();

    // Backend advances planning -> awaitingPlan silently.
    expect(mock.advanceAsyncTransitions(started.id)).toBe(1);
    await useBotsStore.getState().refreshSummaries();
    await useBotsStore.getState().syncActiveAndStaleRunDetails();

    const awaiting = useBotsStore.getState().runsById[started.id];
    expect(awaiting?.status).toBe("awaitingPlan");
    expect(awaiting?.plan?.items).toHaveLength(2);
    expect(
      useBotsStore.getState().runsPagesByBot[bot.id]?.items[0]?.status,
    ).toBe("awaitingPlan");

    // Confirm plan -> executing, then advance executing -> review.
    const confirmed = await useBotsStore.getState().confirmPlan(
      started.id,
      awaiting?.revision as number,
      (awaiting?.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    );
    expect(confirmed.status).toBe("executing");
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(true);

    expect(mock.advanceAsyncTransitions(started.id)).toBe(1);
    await useBotsStore.getState().refreshSummaries();
    await useBotsStore.getState().syncActiveAndStaleRunDetails();

    expect(useBotsStore.getState().runsById[started.id]?.status).toBe("review");
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);

    // Even if a stale cached Run in runsById is forcibly left in `executing`,
    // authoritative `summaries` keeps selectHasActiveBotRuns false and sync pulls terminal state.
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
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);
    await useBotsStore.getState().syncActiveAndStaleRunDetails();
    expect(useBotsStore.getState().runsById[started.id]?.status).toBe("review");
  });

  test("BUG-04: reconcileRun deduplicates concurrent calls, handles reprobe pending/settled, and releases slot on confirmStopped", async () => {
    const mock = createMockApi({ bots: { seedDefault: false } });
    const bot = await mock.botSave(makeBotInput({ name: "Reconcile Bot" }));
    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    // 1. Unverified stop -> reconciling -> reprobe stays reconciling -> confirmStopped releases slot.
    const planned = await useBotsStore
      .getState()
      .startRun(bot.id, "plan", "[mock:unverified-stop] Stalled remote worker");
    await useBotsStore.getState().confirmPlan(
      planned.id,
      planned.revision,
      (planned.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    const cancelled = await useBotsStore.getState().cancelRun(planned.id);
    expect(cancelled.status).toBe("reconciling");
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(true);

    const reconcileSpy = vi.spyOn(mock, "botRunReconcile");
    const [r1, r2] = await Promise.all([
      useBotsStore
        .getState()
        .reconcileRun(cancelled.id, cancelled.revision, "reprobe"),
      useBotsStore
        .getState()
        .reconcileRun(cancelled.id, cancelled.revision, "reprobe"),
    ]);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(r1.status).toBe("reconciling");
    expect(r2.revision).toBe(cancelled.revision + 1);

    const settled = await useBotsStore
      .getState()
      .reconcileRun(cancelled.id, r1.revision, "confirmStopped");
    expect(settled.status).toBe("interrupted");
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);

    // Slot is immediately released -> can start another Run right away.
    const nextPlanned = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:unverified-stop] [mock:reprobe-settled] Auto settle on reprobe",
      );
    await useBotsStore.getState().confirmPlan(
      nextPlanned.id,
      nextPlanned.revision,
      (nextPlanned.plan?.items ?? []).map((i) => ({
        id: i.id,
        title: i.title,
        targetKey: i.targetKey,
        prompt: i.prompt,
      })),
    );
    const reconciling2 = await useBotsStore
      .getState()
      .cancelRun(nextPlanned.id);
    expect(reconciling2.status).toBe("reconciling");

    const autoSettled = await useBotsStore
      .getState()
      .reconcileRun(reconciling2.id, reconciling2.revision, "reprobe");
    expect(autoSettled.status).toBe("interrupted");
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);
  });

  test("WP-167 P2-01: selectStaleRunDetailIds & selectIsRunDetailStale detect version/status/timestamp/count drift, exited active runs, and selected missing currentRun", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const botA = await mock.botSave(makeBotInput({ name: "Bot Stale A" }));
    const botB = await mock.botSave(makeBotInput({ name: "Bot Stale B" }));
    const runB = await mock.botRunStart({
      botId: botB.id,
      requestId: "req-stale-b",
      mode: "answer",
      goal: "Run B",
      expectedProfileRevision: botB.revision,
      expectedMemoryRevision: botB.memoryRevision,
    });

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    // Unselected botB has uncached currentRun -> NOT stale until selected.
    expect(selectStaleRunDetailIds(useBotsStore.getState())).toEqual([]);

    // Condition 3: selecting botB with uncached currentRun flags runB.
    useBotsStore.getState().selectBot(botB.id);
    expect(selectStaleRunDetailIds(useBotsStore.getState())).toEqual([runB.id]);

    // Loading detail clears stale flag.
    await useBotsStore.getState().loadRunDetail(runB.id);
    expect(selectStaleRunDetailIds(useBotsStore.getState())).toEqual([]);
    expect(selectIsRunDetailStale(useBotsStore.getState(), runB.id)).toBe(
      false,
    );

    // Condition 1: revision, status, updatedAt, stepCount/completedStepCount/pendingCount drift.
    const cachedRunB = useBotsStore.getState().runsById[runB.id] as BotRun;
    const summaryB = useBotsStore
      .getState()
      .summaries.find((s) => s.id === botB.id) as BotSummary;
    const curB = summaryB.currentRun;
    expect(curB).toBeDefined();
    if (!curB) throw new Error("expected summaryB.currentRun");
    expect(isCachedRunStale(cachedRunB, curB)).toBe(false);
    expect(
      isCachedRunStale(cachedRunB, { ...curB, revision: curB.revision + 1 }),
    ).toBe(true);
    expect(isCachedRunStale(cachedRunB, { ...curB, status: "accepted" })).toBe(
      true,
    );
    expect(
      isCachedRunStale(cachedRunB, { ...curB, updatedAt: curB.updatedAt + 5 }),
    ).toBe(true);
    expect(
      isCachedRunStale(cachedRunB, { ...curB, stepCount: curB.stepCount + 1 }),
    ).toBe(true);
    expect(
      isCachedRunStale(cachedRunB, {
        ...curB,
        completedStepCount: curB.completedStepCount + 1,
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(cachedRunB, {
        ...curB,
        pendingCount: curB.pendingCount + 1,
      }),
    ).toBe(true);
    // Strictly newer local cached revision is never considered stale.
    expect(
      isCachedRunStale(
        { ...cachedRunB, revision: curB.revision + 2, status: "accepted" },
        curB,
      ),
    ).toBe(false);

    // Condition 2: locally cached active run whose Bot's summary says it exited active status or currentRun.
    const startedA = await useBotsStore
      .getState()
      .startRun(
        botA.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Stale active run",
      );
    expect(mock.advanceAsyncTransitions(startedA.id)).toBe(1);
    await useBotsStore.getState().refreshSummaries();
    await useBotsStore.getState().syncActiveAndStaleRunDetails();
    const awaitingA = useBotsStore.getState().runsById[startedA.id] as BotRun;
    await useBotsStore.getState().confirmPlan(
      awaitingA.id,
      awaitingA.revision,
      (awaitingA.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    );
    const executingA = useBotsStore.getState().runsById[startedA.id] as BotRun;
    expect(executingA.status).toBe("executing");

    // Backend settles to review, while botRunGet fails transiently.
    const failSpy = vi
      .spyOn(mock, "botRunGet")
      .mockRejectedValue(new Error("transient ipc failure"));
    expect(mock.advanceAsyncTransitions(startedA.id)).toBe(1);
    await useBotsStore
      .getState()
      .refreshSummaries(undefined, { skipDetailSync: true });

    // Summary is review, cached run is still executing -> flagged stale!
    expect(selectHasActiveBotRuns(useBotsStore.getState())).toBe(false);
    expect(selectStaleRunDetailIds(useBotsStore.getState())).toContain(
      startedA.id,
    );
    expect(selectIsRunDetailStale(useBotsStore.getState(), startedA.id)).toBe(
      true,
    );

    // Background sync preserves runErrorById and does not increment manualDetailRefreshSeq.
    const seqBefore = useBotsStore.getState().manualDetailRefreshSeq;
    await useBotsStore.getState().syncActiveAndStaleRunDetails();
    expect(useBotsStore.getState().manualDetailRefreshSeq).toBe(seqBefore);
    expect(useBotsStore.getState().runErrorById[startedA.id]).not.toBeNull();

    // Exhausted flag marks run, and manual loadRunDetail increments seq + clears error & exhausted on recovery.
    useBotsStore.getState().setStaleDetailRetryExhausted([startedA.id]);
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[startedA.id],
    ).toBe(true);

    failSpy.mockRestore();
    await useBotsStore.getState().loadRunDetail(startedA.id);
    expect(useBotsStore.getState().manualDetailRefreshSeq).toBe(seqBefore + 1);
    expect(useBotsStore.getState().runsById[startedA.id]?.status).toBe(
      "review",
    );
    expect(useBotsStore.getState().runErrorById[startedA.id]).toBeNull();
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[startedA.id],
    ).toBeUndefined();
    expect(selectStaleRunDetailIds(useBotsStore.getState())).toEqual([]);
  });

  test("WP-167 P2-02: unifies expectedMemoryRevision across profile/summary/memory cache, preserves unsaved memory drafts, and keeps botMemoryGet at 0 when memory was never opened", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const botA = await mock.botSave(makeBotInput({ name: "Never Opened Mem" }));
    const botB = await mock.botSave(makeBotInput({ name: "Opened Mem Bot" }));

    const memGetSpy = vi.spyOn(mock, "botMemoryGet");
    useBotsStore.getState().setApi(mock);

    // 1. Never opened Memory tab: external edit -> conflict -> refreshSummaries/loadBotDetail -> 0 botMemoryGet calls & retry succeeds!
    await useBotsStore.getState().loadSummaries();
    await useBotsStore.getState().loadBotDetail(botA.id);
    const extA = await mock.botMemorySave({
      botId: botA.id,
      expectedRevision: botA.memoryRevision,
      markdown: "external update for A",
    });
    await expect(
      useBotsStore.getState().startRun(botA.id, "answer", "goal A"),
    ).rejects.toMatchObject({ code: "conflict" });

    // Even refreshSummaries() alone syncs profilesById[botA.id].memoryRevision without calling botMemoryGet!
    await useBotsStore.getState().refreshSummaries();
    expect(memGetSpy).toHaveBeenCalledTimes(0);
    expect(useBotsStore.getState().profilesById[botA.id]?.memoryRevision).toBe(
      extA.revision,
    );

    const startSpy = vi.spyOn(mock, "botRunStart");
    const runA = await useBotsStore
      .getState()
      .startRun(botA.id, "answer", "goal A");
    expect(runA.memoryRevision).toBe(extA.revision);
    expect(startSpy.mock.calls[0][0].expectedMemoryRevision).toBe(
      extA.revision,
    );
    expect(memGetSpy).toHaveBeenCalledTimes(0);

    // 2. Opened Memory tab WITHOUT unsaved draft (Astra repro):
    // loadBotDetail + loadMemory -> external edit -> conflict -> loadBotDetail + refreshSummaries -> retry uses latest revision!
    await useBotsStore.getState().loadBotDetail(botB.id);
    await useBotsStore.getState().loadMemory(botB.id);
    expect(memGetSpy).toHaveBeenCalledTimes(1);

    const extB1 = await mock.botMemorySave({
      botId: botB.id,
      expectedRevision: botB.memoryRevision,
      markdown: "changed externally v1",
    });
    await expect(
      useBotsStore.getState().startRun(botB.id, "answer", "goal B1"),
    ).rejects.toMatchObject({ code: "conflict" });

    await Promise.allSettled([
      useBotsStore.getState().loadBotDetail(botB.id),
      useBotsStore.getState().refreshSummaries(),
    ]);
    expect(useBotsStore.getState().memoryStaleByBot[botB.id]).toBe(true);
    expect(useBotsStore.getState().memoryConflictByBot[botB.id]).toBeFalsy();

    startSpy.mockClear();
    const runB1 = await useBotsStore
      .getState()
      .startRun(botB.id, "answer", "goal B1");
    expect(startSpy.mock.calls[0][0].expectedMemoryRevision).toBe(
      extB1.revision,
    );
    expect(runB1.memoryRevision).toBe(extB1.revision);

    // Reloading memory with NO unsaved draft aligns memoryDraftByBot to latest disk markdown and clears stale flag.
    await useBotsStore.getState().loadMemory(botB.id);
    expect(useBotsStore.getState().memoryByBot[botB.id]?.revision).toBe(
      extB1.revision,
    );
    expect(useBotsStore.getState().memoryDraftByBot[botB.id]).toBe(
      "changed externally v1",
    );
    expect(useBotsStore.getState().memoryStaleByBot[botB.id]).toBe(false);

    // 3. Opened Memory tab WITH unsaved draft: external edit + loadMemory MUST preserve draft and surface conflict!
    useBotsStore.getState().setMemoryDraft(botB.id, "my unsaved local draft");
    const extB2 = await mock.botMemorySave({
      botId: botB.id,
      expectedRevision: extB1.revision,
      markdown: "changed externally v2",
    });
    await expect(
      useBotsStore.getState().startRun(botB.id, "answer", "goal B2"),
    ).rejects.toMatchObject({ code: "conflict" });

    await Promise.allSettled([
      useBotsStore.getState().loadBotDetail(botB.id),
      useBotsStore.getState().refreshSummaries(),
      useBotsStore.getState().loadMemory(botB.id),
    ]);
    expect(useBotsStore.getState().memoryByBot[botB.id]?.revision).toBe(
      extB2.revision,
    );
    expect(useBotsStore.getState().memoryDraftByBot[botB.id]).toBe(
      "my unsaved local draft",
    );
    expect(useBotsStore.getState().memoryConflictByBot[botB.id]).toBe(true);

    startSpy.mockClear();
    const runB2 = await useBotsStore
      .getState()
      .startRun(botB.id, "answer", "goal B2");
    expect(startSpy.mock.calls[0][0].expectedMemoryRevision).toBe(
      extB2.revision,
    );
    expect(runB2.memoryRevision).toBe(extB2.revision);
    expect(useBotsStore.getState().memoryDraftByBot[botB.id]).toBe(
      "my unsaved local draft",
    );

    // 4. Ordinary saveMemory is blocked while unresolved conflict exists; explicit overwrite syncs profilesById and summaries memoryRevision.
    await expect(
      useBotsStore.getState().saveMemory(botB.id, "saved merged memory"),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    expect((await mock.botMemoryGet(botB.id)).markdown).toBe(
      "changed externally v2",
    );

    const savedMem = await useBotsStore
      .getState()
      .saveMemory(botB.id, "saved merged memory", extB2.revision, {
        allowOverwriteConflict: true,
      });
    expect(useBotsStore.getState().profilesById[botB.id]?.memoryRevision).toBe(
      savedMem.revision,
    );
    expect(
      useBotsStore.getState().summaries.find((s) => s.id === botB.id)
        ?.memoryRevision,
    ).toBe(savedMem.revision);
  });

  test("WP-169 P1-04: blocks ordinary saveMemory on external conflict, tracks baseRevision & serverLoaded preview, and requires explicit resolution", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: { now: () => (clock += 1_000), seedDefault: false },
    });
    const bot = await mock.botSave(makeBotInput({ name: "Guard Bot" }));
    const unopenedBot = await mock.botSave(
      makeBotInput({ name: "Unopened Guard Bot" }),
    );
    const memGetSpy = vi.spyOn(mock, "botMemoryGet");
    const memSaveSpy = vi.spyOn(mock, "botMemorySave");

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    // Seed V2 on disk, open Memory tab -> baseRevision = V2.
    const v2 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: bot.memoryRevision,
      markdown: "disk v2",
    });
    memSaveSpy.mockClear();

    await useBotsStore.getState().loadMemory(bot.id);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      v2.revision,
    );
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);

    // User edits unsaved draft based on V2, then external actor updates disk to V3.
    useBotsStore.getState().setMemoryDraft(bot.id, "unsaved draft from v2");
    const v3 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v2.revision,
      markdown: "external disk v3",
    });
    memSaveSpy.mockClear();

    // Chat conflict refresh invokes loadMemory(bot.id) -> V3 is pulled locally, draft & old baseRevision (V2) preserved!
    await useBotsStore.getState().loadMemory(bot.id);
    expect(useBotsStore.getState().memoryByBot[bot.id]?.revision).toBe(
      v3.revision,
    );
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      v2.revision,
    );
    expect(useBotsStore.getState().memoryDraftByBot[bot.id]).toBe(
      "unsaved draft from v2",
    );
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(true);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(true);

    // Ordinary saveMemory (with or without passing v3.revision) MUST be rejected with ZERO botMemorySave calls!
    await expect(
      useBotsStore.getState().saveMemory(bot.id, "unsaved draft from v2"),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    await expect(
      useBotsStore
        .getState()
        .saveMemory(bot.id, "unsaved draft from v2", v3.revision),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    expect(memSaveSpy).toHaveBeenCalledTimes(0);
    expect((await mock.botMemoryGet(bot.id)).markdown).toBe("external disk v3");

    // Adopting latest version via discardMemoryDraft clears conflict and aligns baseRevision to V3.
    useBotsStore.getState().discardMemoryDraft(bot.id);
    expect(useBotsStore.getState().memoryDraftByBot[bot.id]).toBe(
      "external disk v3",
    );
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      v3.revision,
    );
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
    expect(useBotsStore.getState().memoryStaleByBot[bot.id]).toBe(false);
    expect(useBotsStore.getState().memoryErrorByBot[bot.id]).toBeNull();

    // Direct save collision flow: edit on V3 -> external edit to V4 -> ordinary save fails -> serverLoaded is false!
    useBotsStore.getState().setMemoryDraft(bot.id, "collision draft from v3");
    const v4 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v3.revision,
      markdown: "external disk v4",
    });
    memSaveSpy.mockClear();

    await expect(
      useBotsStore.getState().saveMemory(bot.id, "collision draft from v3"),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(memSaveSpy).toHaveBeenCalledTimes(1);
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(true);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      v3.revision,
    );

    // Even passing allowOverwriteConflict BEFORE loading V4 MUST be rejected without hitting disk!
    memSaveSpy.mockClear();
    await expect(
      useBotsStore
        .getState()
        .saveMemory(bot.id, "collision draft from v3", v4.revision, {
          allowOverwriteConflict: true,
        }),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    expect(memSaveSpy).toHaveBeenCalledTimes(0);

    // Load V4 while preserving draft -> serverLoaded flips to true, baseRevision remains V3.
    await useBotsStore.getState().loadMemory(bot.id, { preserveDraft: true });
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(true);
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      v3.revision,
    );

    // If disk changes AGAIN (V4 -> V5) and summaries refresh detects it, stale preview flips serverLoaded back to false!
    const v5 = await mock.botMemorySave({
      botId: bot.id,
      expectedRevision: v4.revision,
      markdown: "external disk v5",
    });
    await useBotsStore.getState().refreshSummaries();
    expect(useBotsStore.getState().memoryStaleByBot[bot.id]).toBe(true);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);

    memSaveSpy.mockClear();
    await expect(
      useBotsStore
        .getState()
        .saveMemory(bot.id, "collision draft from v3", v4.revision, {
          allowOverwriteConflict: true,
        }),
    ).rejects.toMatchObject({
      code: "conflict",
      reasonCode: "memoryConflict",
    });
    expect(memSaveSpy).toHaveBeenCalledTimes(0);

    // Reload V5 keeping draft -> explicit overwrite now succeeds cleanly!
    await useBotsStore.getState().loadMemory(bot.id, { preserveDraft: true });
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(true);
    const savedV6 = await useBotsStore
      .getState()
      .saveMemory(bot.id, "collision draft from v3", v5.revision, {
        allowOverwriteConflict: true,
      });
    expect(savedV6.markdown).toBe("collision draft from v3");
    expect(useBotsStore.getState().memoryBaseRevisionByBot[bot.id]).toBe(
      savedV6.revision,
    );
    expect(useBotsStore.getState().memoryConflictByBot[bot.id]).toBe(false);
    expect(
      useBotsStore.getState().memoryConflictServerLoadedByBot[bot.id],
    ).toBe(false);

    // Unopened bot invariant: external edit + loadBotDetail + refreshSummaries triggers 0 botMemoryGet for unopenedBot.
    const callsForUnopenedBefore = memGetSpy.mock.calls.filter(
      (c) => c[0] === unopenedBot.id,
    ).length;
    await mock.botMemorySave({
      botId: unopenedBot.id,
      expectedRevision: unopenedBot.memoryRevision,
      markdown: "external for unopened",
    });
    await useBotsStore.getState().loadBotDetail(unopenedBot.id);
    await useBotsStore.getState().refreshSummaries();
    const callsForUnopenedAfter = memGetSpy.mock.calls.filter(
      (c) => c[0] === unopenedBot.id,
    ).length;
    expect(callsForUnopenedBefore).toBe(0);
    expect(callsForUnopenedAfter).toBe(0);
  });

  test("WP-170 P2-03: tracks per-run exhaustion fingerprints, skips exhausted runs in background sync while preserving UI staleness, and auto-clears on fingerprint change or manual load", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const botA = await mock.botSave(makeBotInput({ name: "Bot Exhaust A" }));
    const botB = await mock.botSave(makeBotInput({ name: "Bot Healthy B" }));

    useBotsStore.getState().setApi(mock);
    await useBotsStore.getState().loadSummaries();

    // Advance Bot A into executing, Bot B into planning.
    const runA = await useBotsStore
      .getState()
      .startRun(
        botA.id,
        "plan",
        "[mock:async-plan] [mock:async-exec] [mock:silent-async] Run A",
      );
    expect(mock.advanceAsyncTransitions(runA.id)).toBe(1);
    await useBotsStore.getState().refreshSummaries();
    await useBotsStore.getState().syncActiveAndStaleRunDetails();
    const awaitingA = useBotsStore.getState().runsById[runA.id] as BotRun;
    await useBotsStore.getState().confirmPlan(
      awaitingA.id,
      awaitingA.revision,
      (awaitingA.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    );

    const runB = await useBotsStore
      .getState()
      .startRun(botB.id, "plan", "[mock:async-plan] [mock:silent-async] Run B");

    // Move Run A to review and Run B to awaitingPlan on backend; pull summaries only.
    expect(mock.advanceAsyncTransitions(runA.id)).toBe(1);
    expect(mock.advanceAsyncTransitions(runB.id)).toBe(1);
    await useBotsStore
      .getState()
      .refreshSummaries(undefined, { skipDetailSync: true });

    const summaryRunA = useBotsStore
      .getState()
      .summaries.find((s) => s.id === botA.id)?.currentRun;
    expect(summaryRunA?.status).toBe("review");
    const fpA = computeRunSummaryFingerprint(summaryRunA);
    expect(selectRunSummaryFingerprint(useBotsStore.getState(), runA.id)).toBe(
      fpA,
    );
    expect(computeRunSummaryFingerprint(null)).toBe(
      EXITED_RUN_SUMMARY_FINGERPRINT,
    );
    expect(
      selectRunSummaryFingerprint(useBotsStore.getState(), "run-nonexistent"),
    ).toBe(EXITED_RUN_SUMMARY_FINGERPRINT);

    // Mark ONLY Run A as exhausted -> UI stale selector keeps both, retryable selector excludes Run A!
    useBotsStore.getState().setStaleDetailRetryExhausted([runA.id], true);
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
      true,
    );
    expect(
      useBotsStore.getState().runDetailExhaustedFingerprintById[runA.id],
    ).toBe(fpA);
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[runB.id],
    ).toBeUndefined();

    expect(selectStaleRunDetailIds(useBotsStore.getState())).toContain(runA.id);
    expect(selectStaleRunDetailIds(useBotsStore.getState())).toContain(runB.id);
    expect(selectRetryableStaleRunDetailIds(useBotsStore.getState())).toEqual([
      runB.id,
    ]);

    // Default background syncActiveAndStaleRunDetails skips exhausted Run A and fetches ONLY Run B!
    const runGetSpy = vi.spyOn(mock, "botRunGet");
    await useBotsStore.getState().syncActiveAndStaleRunDetails();
    expect(runGetSpy.mock.calls.map((c) => c[0])).toEqual([runB.id]);
    expect(useBotsStore.getState().runsById[runB.id]?.status).toBe(
      "awaitingPlan",
    );
    expect(useBotsStore.getState().runsById[runA.id]?.status).toBe("executing");

    // Repeated summary refresh with unchanged fingerprint still makes 0 botRunGet calls for Run A!
    runGetSpy.mockClear();
    await useBotsStore.getState().refreshSummaries();
    expect(runGetSpy).toHaveBeenCalledTimes(0);
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
      true,
    );

    // Explicit skipExhausted: false overrides and fetches Run A when requested.
    const failRunASpy = vi
      .spyOn(mock, "botRunGet")
      .mockRejectedValueOnce(new Error("still failing"));
    await useBotsStore
      .getState()
      .syncActiveAndStaleRunDetails({ skipExhausted: false });
    expect(failRunASpy).toHaveBeenCalledWith(runA.id);

    // When backend advances Run A's summary (acceptRun -> revision & status change),
    // refreshSummaries automatically clears exhaustion and allows Run A to sync!
    const backendRunA = await mock.botRunGet(runA.id);
    await mock.botRunAccept({
      runId: runA.id,
      expectedRevision: backendRunA.revision,
    });
    runGetSpy.mockClear();
    await useBotsStore
      .getState()
      .refreshSummaries(undefined, { skipDetailSync: true });
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[runA.id],
    ).toBeUndefined();
    expect(
      useBotsStore.getState().runDetailExhaustedFingerprintById[runA.id],
    ).toBeUndefined();
    expect(selectRetryableStaleRunDetailIds(useBotsStore.getState())).toEqual([
      runA.id,
    ]);

    await useBotsStore.getState().syncActiveAndStaleRunDetails();
    expect(runGetSpy.mock.calls.map((c) => c[0])).toEqual([runA.id]);
    expect(useBotsStore.getState().runsById[runA.id]?.status).toBe("accepted");

    // Manual loadRunDetail clears ONLY target run's exhaustion and records manualDetailRefreshRunId.
    useBotsStore
      .getState()
      .setStaleDetailRetryExhausted([runA.id, runB.id], true);
    const seqBefore = useBotsStore.getState().manualDetailRefreshSeq;
    await useBotsStore.getState().loadRunDetail(runB.id);
    expect(useBotsStore.getState().manualDetailRefreshSeq).toBe(seqBefore + 1);
    expect(useBotsStore.getState().manualDetailRefreshRunId).toBe(runB.id);
    expect(
      useBotsStore.getState().runDetailRetryExhaustedById[runB.id],
    ).toBeUndefined();
    expect(useBotsStore.getState().runDetailRetryExhaustedById[runA.id]).toBe(
      true,
    );
  });

  test.each(["manualPending", "manualFailed", "summaryCurrent"] as const)(
    "WP-183 P2-24 (%s): superseded loadRunDetail lags behind refreshed runsPagesByBot and is strictly dropped without clearing newer request state",
    async (mode) => {
      const mock = createMockApi({
        bots: {
          seedDefault: false,
          asyncTransitionDelayMs: null,
          emitAsyncTaskEvents: false,
        },
      });
      const bot = await mock.botSave(
        makeBotInput({ name: "Cross-Source Guard Bot" }),
      );
      useBotsStore.getState().setApi(mock);

      const started = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:silent-async] pending",
        );
      const runId = started.id;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useBotsStore.getState().runsById[runId]?.status).toBe("planning");

      const origGet = mock.botRunGet.bind(mock);
      const origList = mock.botList.bind(mock);
      const oldGate = createDeferred<void>();
      const newGate = createDeferred<void>();
      const listGate = createDeferred<void>();

      let capturedStatus = "";
      vi.spyOn(mock, "botRunGet")
        .mockImplementationOnce(async (key) => {
          const snapshot = await origGet(key);
          capturedStatus = snapshot.status;
          await oldGate.promise;
          return snapshot;
        })
        .mockImplementationOnce(async (key) => {
          if (mode === "manualFailed") {
            throw new Error("manual refresh failed");
          }
          await newGate.promise;
          return origGet(key);
        });
      vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
        await listGate.promise;
        return origList(include);
      });

      try {
        // Advance backend planning (rev 1) -> awaitingPlan (rev 2); start old loadRunDetail.
        expect(mock.advanceAsyncTransitions(runId)).toBe(1);
        const oldDetailPromise = useBotsStore.getState().loadRunDetail(runId);
        await Promise.resolve();
        expect(capturedStatus).toBe("awaitingPlan");

        // stopAll() moves backend to cancelled (rev 3) while post-stop botList is paused,
        // so summaries[].currentRun remains at planning (rev 1).
        const report = await useBotsStore.getState().stopAll();
        expect(report.requestedCount).toBe(1);
        expect(
          useBotsStore.getState().summaries.find((b) => b.id === bot.id)
            ?.currentRun?.status,
        ).toBe("planning");

        // Refreshing Runs history populates runsPagesByBot with cancelled (rev 3).
        await useBotsStore.getState().loadRuns(bot.id, true);
        const historyItem = useBotsStore
          .getState()
          .runsPagesByBot[bot.id]?.items.find((item) => item.id === runId);
        expect(historyItem?.status).toBe("cancelled");
        expect(historyItem?.revision).toBe(3);

        // User opens the run again: newer loadRunDetail either hangs or fails.
        const newerDetailPromise = useBotsStore
          .getState()
          .loadRunDetail(runId)
          .catch(() => null);
        await Promise.resolve();

        if (mode === "summaryCurrent") {
          listGate.resolve();
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(
            useBotsStore.getState().summaries.find((b) => b.id === bot.id)
              ?.currentRun?.status,
          ).toBe("cancelled");
        }
        if (mode === "manualFailed") {
          await newerDetailPromise;
          expect(useBotsStore.getState().runErrorById[runId]).toBeTruthy();
          expect(useBotsStore.getState().runLoadingById[runId]).toBe(false);
        }

        // Release obsolete rev 2 response: must be strictly dropped!
        oldGate.resolve();
        const oldResult = await oldDetailPromise;
        const stateAfterOld = useBotsStore.getState();

        expect(oldResult).toBeNull();
        expect(stateAfterOld.runsById[runId]?.status).not.toBe("awaitingPlan");
        expect(
          stateAfterOld.runsPagesByBot[bot.id]?.items.find(
            (item) => item.id === runId,
          )?.status,
        ).toBe("cancelled");

        if (mode === "manualFailed") {
          expect(stateAfterOld.runsById[runId]?.status).toBe("planning");
          expect(
            stateAfterOld.summaries.find((b) => b.id === bot.id)?.currentRun
              ?.status,
          ).toBe("planning");
          expect(stateAfterOld.runErrorById[runId]).toBeTruthy();
          expect(stateAfterOld.runLoadingById[runId]).toBe(false);
        } else if (mode === "manualPending") {
          expect(stateAfterOld.runsById[runId]?.status).toBe("planning");
          expect(
            stateAfterOld.summaries.find((b) => b.id === bot.id)?.currentRun
              ?.status,
          ).toBe("planning");
          expect(stateAfterOld.runLoadingById[runId]).toBe(true);
          expect(stateAfterOld.runErrorById[runId]).toBeNull();
        } else {
          expect(stateAfterOld.runsById[runId]?.status).toBe("cancelled");
          expect(
            stateAfterOld.summaries.find((b) => b.id === bot.id)?.currentRun
              ?.status,
          ).toBe("cancelled");
          expect(stateAfterOld.runLoadingById[runId]).toBe(false);
        }

        // Unblock newer fetch and confirm clean final convergence.
        newGate.resolve();
        listGate.resolve();
        await newerDetailPromise;
        if (mode !== "manualFailed") {
          expect(useBotsStore.getState().runsById[runId]?.status).toBe(
            "cancelled",
          );
          expect(useBotsStore.getState().runLoadingById[runId]).toBe(false);
        }
      } finally {
        oldGate.resolve();
        newGate.resolve();
        listGate.resolve();
      }
    },
  );

  test("WP-183 P2-24 positive control & cross-source precedence: superseded fetch matching freshest source across currentRun and runsPagesByBot converges cleanly", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mock.botSave(
      makeBotInput({ name: "Cross-Source Positive Control Bot" }),
    );
    useBotsStore.getState().setApi(mock);

    const started = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] positive control",
      );
    const runId = started.id;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useBotsStore.getState().runsById[runId]?.status).toBe("planning");

    const origGet = mock.botRunGet.bind(mock);
    const origList = mock.botList.bind(mock);
    const listGate = createDeferred<void>();
    const oldGate = createDeferred<void>();
    const newGate = createDeferred<void>();

    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      await listGate.promise;
      return origList(include);
    });

    // Advance planning (rev 1) -> awaitingPlan (rev 2) -> stopAll cancelled (rev 3)
    // while post-stop botList is paused so summaries[].currentRun stays planning (rev 1).
    expect(mock.advanceAsyncTransitions(runId)).toBe(1);
    await useBotsStore.getState().stopAll();
    await useBotsStore.getState().loadRuns(bot.id, true);
    expect(
      useBotsStore.getState().summaries.find((b) => b.id === bot.id)?.currentRun
        ?.status,
    ).toBe("planning");
    expect(
      useBotsStore
        .getState()
        .runsPagesByBot[bot.id]?.items.find((item) => item.id === runId)
        ?.status,
    ).toBe("cancelled");

    // Superseded fetch #1 genuinely carries cancelled (rev 3) matching runsPagesByBot,
    // while follow-up fetch #2 hangs and later rejects.
    vi.spyOn(mock, "botRunGet")
      .mockImplementationOnce(async (key) => {
        const snapshot = await origGet(key);
        await oldGate.promise;
        return snapshot;
      })
      .mockImplementationOnce(async () => {
        await newGate.promise;
        throw new Error("redundant follow-up failed");
      });

    try {
      const firstFetch = useBotsStore.getState().loadRunDetail(runId);
      await Promise.resolve();
      const secondFetch = useBotsStore
        .getState()
        .loadRunDetail(runId, { background: true })
        .catch(() => null);
      await Promise.resolve();

      oldGate.resolve();
      const converged = await firstFetch;
      expect(converged?.status).toBe("cancelled");
      expect(converged?.revision).toBe(3);
      expect(useBotsStore.getState().runsById[runId]?.status).toBe("cancelled");
      expect(
        useBotsStore.getState().summaries.find((b) => b.id === bot.id)
          ?.currentRun?.status,
      ).toBe("cancelled");
      expect(useBotsStore.getState().runLoadingById[runId]).toBe(false);
      expect(useBotsStore.getState().runErrorById[runId]).toBeNull();

      // Late rejection of invalidated redundant fetch must NOT set error or touch state.
      newGate.resolve();
      await secondFetch;
      expect(useBotsStore.getState().runsById[runId]?.status).toBe("cancelled");
      expect(useBotsStore.getState().runErrorById[runId]).toBeNull();
    } finally {
      oldGate.resolve();
      newGate.resolve();
      listGate.resolve();
    }

    // Reverse source precedence (summaries[].currentRun newer than stale runsPagesByBot)
    // AND same-revision updatedAt tie-break.
    const bot2 = await mock.botSave(
      makeBotInput({ name: "Reverse Source & Same-Rev Bot" }),
    );
    const run2 = await useBotsStore
      .getState()
      .startRun(
        bot2.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] reverse check",
      );
    await useBotsStore.getState().loadRuns(bot2.id, true);
    const stalePageItem = useBotsStore
      .getState()
      .runsPagesByBot[bot2.id]?.items.find((item) => item.id === run2.id);
    expect(stalePageItem?.status).toBe("planning");

    // Advance backend to cancelled (rev 2) and update ONLY summaries[].currentRun
    // while leaving runsPagesByBot pinned at planning (rev 1).
    await mock.botStopAll();
    const cancelledRun2 = await origGet(run2.id);
    expect(cancelledRun2.status).toBe("cancelled");
    expect(cancelledRun2.revision).toBeGreaterThan(run2.revision);

    useBotsStore.setState((state) => ({
      summaries: state.summaries.map((s) =>
        s.id === bot2.id && s.currentRun
          ? {
              ...s,
              currentRun: {
                ...s.currentRun,
                revision: cancelledRun2.revision,
                status: cancelledRun2.status,
                updatedAt: cancelledRun2.updatedAt,
                pendingCount: 0,
                pendingKind: undefined,
                activeTaskIds: [],
              },
            }
          : s,
      ),
    }));

    const revOldGate = createDeferred<void>();
    const revNewGate = createDeferred<void>();
    vi.spyOn(mock, "botRunGet")
      .mockImplementationOnce(async () => {
        await revOldGate.promise;
        return cancelledRun2;
      })
      .mockImplementationOnce(async () => {
        await revNewGate.promise;
        return cancelledRun2;
      });

    try {
      const p1 = useBotsStore.getState().loadRunDetail(run2.id);
      await Promise.resolve();
      const p2 = useBotsStore
        .getState()
        .loadRunDetail(run2.id, { background: true });
      await Promise.resolve();

      revOldGate.resolve();
      const result = await p1;
      expect(result?.status).toBe("cancelled");
      expect(useBotsStore.getState().runsById[run2.id]?.status).toBe(
        "cancelled",
      );
      expect(useBotsStore.getState().runLoadingById[run2.id]).toBe(false);

      revNewGate.resolve();
      await p2;
    } finally {
      revOldGate.resolve();
      revNewGate.resolve();
    }

    // Same-revision tie-break: when runsPagesByBot has higher updatedAt at the same revision,
    // an older same-revision snapshot matching summaries[].currentRun is dropped.
    const sameRevBase = useBotsStore.getState().runsById[run2.id] as BotRun;
    const olderSameRev: BotRun = {
      ...sameRevBase,
      revision: sameRevBase.revision + 1,
      updatedAt: sameRevBase.updatedAt + 1_000,
    };
    const newerSameRev: BotRun = {
      ...olderSameRev,
      updatedAt: olderSameRev.updatedAt + 5_000,
    };
    useBotsStore.setState((state) => ({
      summaries: state.summaries.map((s) =>
        s.id === bot2.id && s.currentRun
          ? {
              ...s,
              currentRun: {
                ...s.currentRun,
                revision: olderSameRev.revision,
                updatedAt: olderSameRev.updatedAt,
              },
            }
          : s,
      ),
      runsPagesByBot: {
        ...state.runsPagesByBot,
        [bot2.id]: {
          ...(state.runsPagesByBot[bot2.id] ?? {
            items: [],
            nextCursor: null,
            hasMore: false,
            loading: false,
            error: null,
          }),
          items: [
            {
              ...(state.runsPagesByBot[bot2.id]?.items[0] as NonNullable<
                typeof stalePageItem
              >),
              revision: newerSameRev.revision,
              status: newerSameRev.status,
              updatedAt: newerSameRev.updatedAt,
              pendingCount: 0,
              pendingKind: undefined,
              activeTaskIds: [],
            },
          ],
        },
      },
    }));

    const tieOldGate = createDeferred<void>();
    const tieNewGate = createDeferred<void>();
    vi.spyOn(mock, "botRunGet")
      .mockImplementationOnce(async () => {
        await tieOldGate.promise;
        return olderSameRev;
      })
      .mockImplementationOnce(async () => {
        await tieNewGate.promise;
        return newerSameRev;
      });

    try {
      const staleSameRevPromise = useBotsStore
        .getState()
        .loadRunDetail(run2.id);
      await Promise.resolve();
      const freshSameRevPromise = useBotsStore
        .getState()
        .loadRunDetail(run2.id);
      await Promise.resolve();

      tieOldGate.resolve();
      expect(await staleSameRevPromise).toBeNull();
      expect(useBotsStore.getState().runsById[run2.id]?.updatedAt).toBe(
        sameRevBase.updatedAt,
      );
      expect(useBotsStore.getState().runLoadingById[run2.id]).toBe(true);

      tieNewGate.resolve();
      const finalSameRev = await freshSameRevPromise;
      expect(finalSameRev?.updatedAt).toBe(newerSameRev.updatedAt);
      expect(useBotsStore.getState().runLoadingById[run2.id]).toBe(false);
    } finally {
      tieOldGate.resolve();
      tieNewGate.resolve();
    }
  });

  test.each(["manual", "background", "current"] as const)(
    "WP-186 P2-27 (%s): un-superseded loadRunDetail validates against refreshed runsPagesByBot, never regresses to awaitingPlan, and backfills once",
    async (mode) => {
      const mock = createMockApi({
        bots: {
          seedDefault: false,
          asyncTransitionDelayMs: null,
          emitAsyncTaskEvents: false,
        },
      });
      const bot = await mock.botSave(
        makeBotInput({ name: "Unified Detail Version Guard Bot" }),
      );
      useBotsStore.getState().setApi(mock);

      const started = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:silent-async] single detail guard",
        );
      const runId = started.id;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useBotsStore.getState().runsById[runId]?.status).toBe("planning");

      const origGet = mock.botRunGet.bind(mock);
      const origList = mock.botList.bind(mock);
      const oldGate = createDeferred<void>();
      const listGate = createDeferred<void>();

      let capturedStatus = "";
      let getCallCount = 0;
      vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
        if (key !== runId) return origGet(key);
        getCallCount += 1;
        if (getCallCount === 1) {
          if (mode === "current") await oldGate.promise;
          const snapshot = await origGet(key);
          capturedStatus = snapshot.status;
          await oldGate.promise;
          return snapshot;
        }
        return origGet(key);
      });
      vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
        await listGate.promise;
        return origList(include);
      });

      try {
        // Advance backend planning (rev 1) -> awaitingPlan (rev 2); start a SINGLE loadRunDetail.
        expect(mock.advanceAsyncTransitions(runId)).toBe(1);
        const detailPromise = useBotsStore.getState().loadRunDetail(runId, {
          background: mode === "background",
        });
        await Promise.resolve();
        if (mode !== "current") {
          expect(capturedStatus).toBe("awaitingPlan");
        }

        // stopAll() moves backend to cancelled (rev 3) while post-stop botList is paused.
        const report = await useBotsStore.getState().stopAll();
        expect(report.requestedCount).toBe(1);
        expect(
          useBotsStore.getState().summaries.find((b) => b.id === bot.id)
            ?.currentRun?.status,
        ).toBe("planning");

        // User only refreshes Runs history -> runsPagesByBot has cancelled (rev 3);
        // runDetailReqSeq is STILL equal to the original single detail request.
        await useBotsStore.getState().loadRuns(bot.id, true);
        const historyItem = useBotsStore
          .getState()
          .runsPagesByBot[bot.id]?.items.find((item) => item.id === runId);
        expect(historyItem?.status).toBe("cancelled");
        expect(historyItem?.revision).toBe(3);

        // Release the un-superseded detail request.
        oldGate.resolve();
        const result = await detailPromise;

        // Allow the bounded single background backfill to settle.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const state = useBotsStore.getState();

        expect(state.runsById[runId]?.status).toBe("cancelled");
        expect(state.runsById[runId]?.revision).toBe(3);
        expect(
          state.summaries.find((b) => b.id === bot.id)?.currentRun?.status,
        ).toBe("cancelled");
        expect(state.runLoadingById[runId]).toBe(false);
        expect(state.runErrorById[runId]).toBeNull();
        expect(selectIsRunDetailStale(state, runId)).toBe(false);

        if (mode === "current") {
          expect(result?.status).toBe("cancelled");
          expect(getCallCount).toBe(1);
        } else {
          expect(result).toBeNull();
          expect(getCallCount).toBe(2);
        }
      } finally {
        oldGate.resolve();
        listGate.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
  );

  test("WP-186 P2-27 bounded backfill guard: stops after max 1 retry when backend persistently returns stale snapshot and handles backfill error cleanly", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mock.botSave(
      makeBotInput({ name: "Bounded Backfill Guard Bot" }),
    );
    useBotsStore.getState().setApi(mock);

    const started = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] bounded backfill",
      );
    const runId = started.id;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const origGet = mock.botRunGet.bind(mock);
    const origList = mock.botList.bind(mock);

    expect(mock.advanceAsyncTransitions(runId)).toBe(1);
    const staleRev2Snapshot = await origGet(runId);
    expect(staleRev2Snapshot.status).toBe("awaitingPlan");
    expect(staleRev2Snapshot.revision).toBe(2);

    const listGate = createDeferred<void>();
    vi.spyOn(mock, "botList").mockImplementationOnce(async (include) => {
      await listGate.promise;
      return origList(include);
    });

    // Part 1: Backend persistently returns stale rev 2 -> must stop after 1 backfill (2 calls total).
    let staleGetCalls = 0;
    const staleSpy = vi
      .spyOn(mock, "botRunGet")
      .mockImplementation(async (key) => {
        if (key !== runId) return origGet(key);
        staleGetCalls += 1;
        return staleRev2Snapshot;
      });

    try {
      await useBotsStore.getState().stopAll();
      await useBotsStore.getState().loadRuns(bot.id, true);
      expect(
        useBotsStore
          .getState()
          .runsPagesByBot[bot.id]?.items.find((item) => item.id === runId)
          ?.status,
      ).toBe("cancelled");

      const firstResult = await useBotsStore.getState().loadRunDetail(runId);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(firstResult).toBeNull();
      expect(staleGetCalls).toBe(2);
      const stateAfterPersistentStale = useBotsStore.getState();
      expect(stateAfterPersistentStale.runsById[runId]?.status).toBe(
        "planning",
      );
      expect(
        stateAfterPersistentStale.summaries.find((b) => b.id === bot.id)
          ?.currentRun?.status,
      ).toBe("planning");
      expect(stateAfterPersistentStale.runLoadingById[runId]).toBe(false);
      expect(
        stateAfterPersistentStale.runLoadingTargetFingerprintById[runId],
      ).toBeUndefined();
      expect(selectIsRunDetailStale(stateAfterPersistentStale, runId)).toBe(
        true,
      );

      // Part 2: Stale initial response followed by a failing backfill records error without regressing runsById.
      staleSpy.mockRestore();
      let errorFlowCalls = 0;
      vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
        if (key !== runId) return origGet(key);
        errorFlowCalls += 1;
        if (errorFlowCalls === 1) {
          return staleRev2Snapshot;
        }
        throw new Error("backfill transport failure");
      });

      const secondResult = await useBotsStore.getState().loadRunDetail(runId);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(secondResult).toBeNull();
      expect(errorFlowCalls).toBe(2);
      const stateAfterBackfillError = useBotsStore.getState();
      expect(stateAfterBackfillError.runsById[runId]?.status).toBe("planning");
      expect(stateAfterBackfillError.runLoadingById[runId]).toBe(false);
      expect(stateAfterBackfillError.runErrorById[runId]?.message).toContain(
        "backfill transport failure",
      );
    } finally {
      listGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

  test.each(["reset", "current"] as const)(
    "WP-186 P2-28 (%s): delayed loadRuns(reset=true) reconciles rows monotonically without regressing cancelled rev 3 to awaitingPlan rev 2",
    async (mode) => {
      const mock = createMockApi({
        bots: {
          seedDefault: false,
          asyncTransitionDelayMs: null,
          emitAsyncTaskEvents: false,
        },
      });
      const bot = await mock.botSave(
        makeBotInput({ name: "History Page Monotonic Guard Bot" }),
      );
      useBotsStore.getState().setApi(mock);

      const started = await useBotsStore
        .getState()
        .startRun(
          bot.id,
          "plan",
          "[mock:async-plan] [mock:silent-async] late history page",
        );
      const runId = started.id;
      await new Promise((resolve) => setTimeout(resolve, 0));

      const origListRuns = mock.botRunList.bind(mock);
      const gate = createDeferred<void>();
      let capturedStatus = "";

      vi.spyOn(mock, "botRunList").mockImplementationOnce(async (...args) => {
        if (mode === "current") await gate.promise;
        const snapshot = await origListRuns(...args);
        capturedStatus = snapshot.items[0]?.status ?? "";
        await gate.promise;
        return snapshot;
      });

      try {
        expect(mock.advanceAsyncTransitions(runId)).toBe(1);
        const pendingPage = useBotsStore.getState().loadRuns(bot.id, true);
        await Promise.resolve();
        if (mode === "reset") {
          expect(capturedStatus).toBe("awaitingPlan");
        }

        await useBotsStore.getState().stopAll();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(useBotsStore.getState().runsById[runId]?.status).toBe(
          "cancelled",
        );
        expect(
          useBotsStore.getState().runsPagesByBot[bot.id]?.items[0]?.status,
        ).toBe("cancelled");

        gate.resolve();
        const returnedPage = await pendingPage;

        const state = useBotsStore.getState();
        const historyItem = state.runsPagesByBot[bot.id]?.items.find(
          (item) => item.id === runId,
        );
        expect(historyItem?.status).toBe("cancelled");
        expect(historyItem?.revision).toBe(3);
        expect(
          returnedPage?.items.find((item) => item.id === runId)?.status,
        ).toBe("cancelled");
        expect(state.runsPagesByBot[bot.id]?.loading).toBe(false);
      } finally {
        gate.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
  );

  test("WP-186 P2-28 pagination boundary & cross-source reconciliation: reset preserves exact page membership, nextCursor, and hasMore without merging older pages", async () => {
    let clock = 1_800_000_000_000;
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
        now: () => (clock += 1_000),
      },
    });
    const bot = await mock.botSave(
      makeBotInput({ name: "Pagination Boundary Bot" }),
    );
    useBotsStore.getState().setApi(mock);

    const run1 = await useBotsStore
      .getState()
      .startRun(bot.id, "answer", "Historical Run 1");
    const run2 = await useBotsStore
      .getState()
      .startRun(bot.id, "answer", "Historical Run 2");
    const run3 = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] Active Run 3",
      );
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Load page 1 (limit=2 -> [run3, run2]) and page 2 (loadMoreRuns -> [run3, run2, run1]).
    const firstPage = await useBotsStore.getState().loadRuns(bot.id, true, 2);
    expect(firstPage?.items.map((item) => item.id)).toEqual([run3.id, run2.id]);
    expect(firstPage?.hasMore).toBe(true);
    const expectedCursor = firstPage?.nextCursor;
    expect(expectedCursor).toBeTruthy();

    await useBotsStore.getState().loadMoreRuns(bot.id, 2);
    expect(
      useBotsStore
        .getState()
        .runsPagesByBot[bot.id]?.items.map((item) => item.id),
    ).toEqual([run3.id, run2.id, run1.id]);
    expect(useBotsStore.getState().runsPagesByBot[bot.id]?.hasMore).toBe(false);

    // Advance run3 -> awaitingPlan (rev 2), start delayed reset first-page fetch (limit=2).
    expect(mock.advanceAsyncTransitions(run3.id)).toBe(1);
    const origListRuns = mock.botRunList.bind(mock);
    const gate = createDeferred<void>();
    vi.spyOn(mock, "botRunList").mockImplementationOnce(async (...args) => {
      const snapshot = await origListRuns(...args);
      expect(snapshot.items.map((item) => item.id)).toEqual([run3.id, run2.id]);
      expect(snapshot.items[0]?.status).toBe("awaitingPlan");
      await gate.promise;
      return snapshot;
    });

    try {
      const delayedReset = useBotsStore.getState().loadRuns(bot.id, true, 2);
      await Promise.resolve();

      // stopAll() moves run3 to cancelled (rev 3).
      await useBotsStore.getState().stopAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useBotsStore.getState().runsById[run3.id]?.status).toBe(
        "cancelled",
      );

      // Release delayed reset first page:
      // 1) run3 MUST keep cancelled (rev 3);
      // 2) exact first-page boundary ([run3, run2], NOT merging run1 from old page 2) MUST be preserved;
      // 3) nextCursor and hasMore MUST match the reset page.
      gate.resolve();
      await delayedReset;

      const pageAfterReset = useBotsStore.getState().runsPagesByBot[bot.id];
      expect(pageAfterReset?.items.map((item) => item.id)).toEqual([
        run3.id,
        run2.id,
      ]);
      expect(pageAfterReset?.items[0]?.status).toBe("cancelled");
      expect(pageAfterReset?.items[0]?.revision).toBe(3);
      expect(pageAfterReset?.hasMore).toBe(true);
      expect(pageAfterReset?.nextCursor).toEqual(expectedCursor);

      // Cross-source check: when ONLY runsById holds a newer revision (runsPagesByBot cleared
      // and summaries lagging), a stale loadRuns page still reconciles against runsById.
      const staleRun3Summary = {
        ...(pageAfterReset?.items[0] as NonNullable<
          typeof pageAfterReset
        >["items"][number]),
        revision: 2,
        status: "awaitingPlan" as const,
        updatedAt: (pageAfterReset?.items[0]?.updatedAt ?? 0) - 500,
      };
      useBotsStore.setState((state) => ({
        runsPagesByBot: {
          ...state.runsPagesByBot,
          [bot.id]: undefined,
        },
        summaries: state.summaries.map((s) =>
          s.id === bot.id ? { ...s, currentRun: staleRun3Summary } : s,
        ),
      }));
      vi.spyOn(mock, "botRunList").mockImplementationOnce(async () => ({
        items: [staleRun3Summary],
        nextCursor: null,
        hasMore: false,
      }));

      await useBotsStore.getState().loadRuns(bot.id, true, 2);
      const reconciledFromDetail =
        useBotsStore.getState().runsPagesByBot[bot.id]?.items[0];
      expect(reconciledFromDetail?.status).toBe("cancelled");
      expect(reconciledFromDetail?.revision).toBe(3);
    } finally {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

  test.each(["approval", "question"] as const)(
    "WP-188 P2-29 (%s): active run with live broker enrichment hydrates in 1 call, preserves live pending metadata across summaries and runsPagesByBot, and keeps isCachedRunStale false",
    async (kind) => {
      const mock = createMockApi({
        bots: {
          seedDefault: false,
          asyncTransitionDelayMs: null,
          emitAsyncTaskEvents: false,
        },
      });
      const bot = await mock.botSave(
        makeBotInput({ name: `Live Broker ${kind} Bot` }),
      );
      useBotsStore.getState().setApi(mock);

      const run = await mock.botRunStart({
        botId: bot.id,
        requestId: `req-wp188-${kind}`,
        mode: "plan",
        goal: `[mock:async-plan] [mock:silent-async] live ${kind}`,
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      const step = run.steps[0];
      expect(step?.status).toBe("running");
      expect(step?.taskId).toBeTruthy();

      const origList = mock.botList.bind(mock);
      const origGet = mock.botRunGet.bind(mock);
      vi.spyOn(mock, "botList").mockImplementation(async (include) => {
        const summaries = await origList(include);
        const target = summaries.find((s) => s.id === bot.id);
        if (
          target?.currentRun?.id === run.id &&
          target.currentRun.revision === run.revision
        ) {
          target.pendingActions.push({
            kind,
            botId: bot.id,
            runId: run.id,
            stepId: step.id,
            taskId: step.taskId,
            turnId: step.turnId,
            requestId: `req-live-${kind}`,
            createdAt: run.updatedAt,
          });
          target.pendingCount += 1;
          target.pendingKind = kind;
          target.currentRun.pendingCount += 1;
          target.currentRun.pendingKind = kind;
        }
        return summaries;
      });

      let getCalls = 0;
      vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
        if (key === run.id) getCalls += 1;
        return origGet(key);
      });

      await useBotsStore
        .getState()
        .refreshSummaries(undefined, { skipDetailSync: true });
      await useBotsStore.getState().loadRuns(bot.id, true);

      // loadRuns must preserve same-revision live broker overlay from summaries[].currentRun.
      const pageBefore =
        useBotsStore.getState().runsPagesByBot[bot.id]?.items[0];
      expect(pageBefore?.pendingCount).toBe(1);
      expect(pageBefore?.pendingKind).toBe(kind);

      const loaded = await useBotsStore.getState().loadRunDetail(run.id);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(getCalls).toBe(1);
      expect(loaded?.status).toBe("planning");

      const state = useBotsStore.getState();
      const cached = state.runsById[run.id];
      const summary = state.summaries.find((s) => s.id === bot.id);
      const pageItem = state.runsPagesByBot[bot.id]?.items.find(
        (item) => item.id === run.id,
      );
      expect(cached?.status).toBe("planning");
      expect(summary?.pendingCount).toBe(1);
      expect(summary?.pendingKind).toBe(kind);
      expect(summary?.pendingActions).toHaveLength(1);
      expect(summary?.currentRun?.pendingCount).toBe(1);
      expect(summary?.currentRun?.pendingKind).toBe(kind);
      expect(pageItem?.pendingCount).toBe(1);
      expect(pageItem?.pendingKind).toBe(kind);
      expect(
        cached && summary?.currentRun
          ? isCachedRunStale(cached, summary.currentRun)
          : true,
      ).toBe(false);
      expect(selectIsRunDetailStale(state, run.id)).toBe(false);
      expect(selectStaleRunDetailIds(state)).toEqual([]);

      // Moving to a strictly newer revision / terminal status uses persisted counts normally.
      await useBotsStore.getState().cancelRun(run.id);
      const afterCancel = useBotsStore.getState();
      const cancelledSummary = afterCancel.summaries.find(
        (s) => s.id === bot.id,
      )?.currentRun;
      const cancelledPageItem = afterCancel.runsPagesByBot[bot.id]?.items.find(
        (item) => item.id === run.id,
      );
      expect(cancelledSummary?.status).toBe("cancelled");
      expect(cancelledSummary?.pendingCount).toBe(0);
      expect(cancelledSummary?.pendingKind).toBeUndefined();
      expect(cancelledPageItem?.status).toBe("cancelled");
      expect(cancelledPageItem?.pendingCount).toBe(0);
      expect(cancelledPageItem?.pendingKind).toBeUndefined();
    },
  );

  test("WP-188 P2-29 guardrails: persisted version/updatedAt/status/exited drift and non-active pending drift remain strictly stale and rejected", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mock.botSave(makeBotInput({ name: "Guardrail Bot" }));
    useBotsStore.getState().setApi(mock);

    const activeRun = await useBotsStore
      .getState()
      .startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] active guardrail",
      );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const activeSummary = useBotsStore
      .getState()
      .summaries.find((s) => s.id === bot.id)?.currentRun;
    expect(activeSummary).toBeDefined();
    if (!activeSummary) throw new Error("expected activeSummary");

    // Live-broker pending overlay alone on active run -> NOT stale.
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        pendingCount: activeSummary.pendingCount + 1,
        pendingKind: "approval",
      }),
    ).toBe(false);

    // Persisted fields on active run -> STILL strictly stale.
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        revision: activeSummary.revision + 1,
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        updatedAt: activeSummary.updatedAt + 10,
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        status: "awaitingPlan",
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        stepCount: activeSummary.stepCount + 1,
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        completedStepCount: activeSummary.completedStepCount + 1,
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        taskIds: [...activeSummary.taskIds, "task-extra"],
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(activeRun, {
        ...activeSummary,
        activeTaskIds: [...activeSummary.activeTaskIds, "task-extra"],
      }),
    ).toBe(true);

    // Non-active (review) run -> pendingCount & pendingKind drift STILL strictly stale.
    const botReview = await mock.botSave(
      makeBotInput({ name: "Review Pending Drift Bot" }),
    );
    const reviewRun = await useBotsStore
      .getState()
      .startRun(botReview.id, "answer", "Sync review run");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reviewRun.status).toBe("review");
    const reviewSummary = useBotsStore
      .getState()
      .summaries.find((s) => s.id === botReview.id)?.currentRun;
    expect(reviewSummary).toBeDefined();
    if (!reviewSummary) throw new Error("expected reviewSummary");
    expect(
      isCachedRunStale(reviewRun, {
        ...reviewSummary,
        pendingCount: reviewSummary.pendingCount + 1,
      }),
    ).toBe(true);
    expect(
      isCachedRunStale(reviewRun, {
        ...reviewSummary,
        pendingKind: "approval",
      }),
    ).toBe(true);
  });

  test("WP-188 P1-05 store guards: deduplicates concurrent same-fingerprint background fetches, tracks authoritative stale-rejected fingerprint across sources, avoids reprobe loops on backoff ticks, and unblocks on version advance or manual retry", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const bot = await mock.botSave(
      makeBotInput({ name: "Stale Rejected Guard Bot" }),
    );
    useBotsStore.getState().setApi(mock);

    const run = await mock.botRunStart({
      botId: bot.id,
      requestId: "req-wp188-stale",
      mode: "plan",
      goal: "[mock:async-plan] [mock:silent-async] stale guard",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    const runId = run.id;
    const staleSnapshot = structuredClone(run);

    // Cancel on backend so authoritative summary is cancelled rev 2 while runsById is empty.
    await mock.botRunCancel(runId);
    await useBotsStore
      .getState()
      .refreshSummaries(undefined, { skipDetailSync: true });
    expect(useBotsStore.getState().runsById[runId]).toBeUndefined();
    const cancelledSummary = useBotsStore
      .getState()
      .summaries.find((s) => s.id === bot.id)?.currentRun;
    expect(cancelledSummary?.status).toBe("cancelled");
    expect(cancelledSummary).toBeDefined();
    if (!cancelledSummary) throw new Error("expected cancelledSummary");
    const cancelledFp = computeRunSummaryFingerprint(cancelledSummary);

    // Part 1: Concurrent same-fingerprint background calls deduplicate to 1 fetch.
    const gate = createDeferred<void>();
    const origGet = mock.botRunGet.bind(mock);
    let getCalls = 0;
    let serveStale = true;
    vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
      if (key !== runId) return origGet(key);
      getCalls += 1;
      if (getCalls === 1) {
        await gate.promise;
      }
      return serveStale ? structuredClone(staleSnapshot) : origGet(key);
    });

    const loadingTransitions: boolean[] = [];
    const unsubscribe = useBotsStore.subscribe((state, prev) => {
      if (state.runLoadingById[runId] !== prev.runLoadingById[runId]) {
        loadingTransitions.push(Boolean(state.runLoadingById[runId]));
      }
    });

    try {
      const bg1 = useBotsStore
        .getState()
        .loadRunDetail(runId, { background: true });
      const bg2 = useBotsStore
        .getState()
        .loadRunDetail(runId, { background: true });
      expect(bg2).toBe(bg1);
      expect(getCalls).toBe(1);

      // Release Call 1 -> stale -> triggers 1 inline reprobe without flashing loading=false ->
      // Call 2 also stale -> clears loading and sets runDetailStaleRejectedFingerprintById.
      gate.resolve();
      expect(await bg1).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(getCalls).toBe(2);
      expect(loadingTransitions).toEqual([true, false]);
      const stateAfterReject = useBotsStore.getState();
      expect(stateAfterReject.runsById[runId]).toBeUndefined();
      expect(stateAfterReject.runLoadingById[runId]).toBe(false);
      expect(stateAfterReject.runErrorById[runId] ?? null).toBeNull();
      expect(
        stateAfterReject.runDetailStaleRejectedFingerprintById[runId],
      ).toBe(cancelledFp);
      expect(selectAuthoritativeRunFingerprint(stateAfterReject, runId)).toBe(
        cancelledFp,
      );
      expect(selectIsRunDetailStaleRejected(stateAfterReject, runId)).toBe(
        true,
      );

      // Part 2: Subsequent background backoff tick makes ONLY 1 fetch (no extra inline reprobe).
      await useBotsStore.getState().loadRunDetail(runId, { background: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getCalls).toBe(3);
      expect(
        selectIsRunDetailStaleRejected(useBotsStore.getState(), runId),
      ).toBe(true);

      // Part 3: Advancing runsPagesByBot to a fresher version unblocks selectIsRunDetailStaleRejected
      // even if summaries[].currentRun has not changed yet.
      const fresherPageItem = {
        ...cancelledSummary,
        revision: cancelledSummary.revision + 1,
        updatedAt: cancelledSummary.updatedAt + 500,
      };
      useBotsStore.setState((state) => ({
        runsPagesByBot: {
          ...state.runsPagesByBot,
          [bot.id]: {
            items: [fresherPageItem],
            nextCursor: null,
            hasMore: false,
            loading: false,
            error: null,
          },
        },
      }));
      expect(
        selectAuthoritativeRunFingerprint(useBotsStore.getState(), runId),
      ).toBe(computeRunSummaryFingerprint(fresherPageItem));
      expect(
        selectIsRunDetailStaleRejected(useBotsStore.getState(), runId),
      ).toBe(false);

      // Restore page back to cancelled rev 2 so stale-rejected applies again,
      // then verify manual retry clears stale-rejected state and recovers cleanly.
      useBotsStore.setState((state) => ({
        runsPagesByBot: {
          ...state.runsPagesByBot,
          [bot.id]: undefined,
        },
      }));
      expect(
        selectIsRunDetailStaleRejected(useBotsStore.getState(), runId),
      ).toBe(true);

      serveStale = false;
      const recovered = await useBotsStore.getState().loadRunDetail(runId);
      expect(recovered?.status).toBe("cancelled");
      const finalState = useBotsStore.getState();
      expect(finalState.runsById[runId]?.status).toBe("cancelled");
      expect(
        finalState.runDetailStaleRejectedFingerprintById[runId],
      ).toBeUndefined();
      expect(selectIsRunDetailStaleRejected(finalState, runId)).toBe(false);

      // Unknown run returns EXITED_RUN_SUMMARY_FINGERPRINT.
      expect(
        selectAuthoritativeRunFingerprint(finalState, "run-nonexistent"),
      ).toBe(EXITED_RUN_SUMMARY_FINGERPRINT);

      // reset() clears runDetailStaleRejectedFingerprintById.
      useBotsStore.setState({
        runDetailStaleRejectedFingerprintById: { [runId]: cancelledFp },
      });
      useBotsStore.getState().reset();
      expect(
        useBotsStore.getState().runDetailStaleRejectedFingerprintById,
      ).toEqual({});
    } finally {
      unsubscribe();
      gate.resolve();
    }
  });
});
