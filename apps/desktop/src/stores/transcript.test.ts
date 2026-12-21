import type { TaskEvent, TaskEventEnvelope } from "@braid/protocol-ts";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../lib/ipc";
import {
  listAvailableScenarios,
  loadScenarioSteps,
} from "../lib/ipc/mock/fixtures";
import {
  applySequentialEvents,
  createTranscriptState,
  hasSequenceGap,
  reduce,
  type TranscriptItem,
  type TranscriptState,
  useTranscriptStore,
} from "./transcript";

const TASK_ID = "task-transcript-test";
const BASE_TS = 1_796_364_000_000;

function envelope(
  seq: number,
  event: TaskEvent,
  turnId: string | null = null,
): TaskEventEnvelope {
  return {
    taskId: TASK_ID,
    seq,
    ts: BASE_TS + seq * 100,
    turnId,
    event,
  };
}

async function loadScenarioEnvelopes(
  scenario: string,
): Promise<TaskEventEnvelope[]> {
  const steps = await loadScenarioSteps(scenario);
  const events: TaskEvent[] = [];
  for (const step of steps) {
    if (step.kind !== "event") continue;
    if (step.when && step.when.optionId !== "allow") continue;
    events.push(step.event);
  }
  if (scenario === "crash") {
    events.push({
      type: "error",
      message: "Mock provider process exited unexpectedly with code 1",
      recoverable: true,
      raw: '{"exit":1}',
    });
  }

  let turnId: string | null = null;
  return events.map((event, index) => {
    if (event.type === "turnStarted") turnId = event.turnId;
    if (event.type === "turnCompleted") turnId = event.turnId;
    return envelope(index + 1, event, turnId);
  });
}

function summarizeItem(item: TranscriptItem) {
  switch (item.kind) {
    case "user":
      return { kind: item.kind, content: item.content };
    case "agent":
      return {
        kind: item.kind,
        text: item.text,
        streaming: item.streaming,
      };
    case "reasoning":
      return {
        kind: item.kind,
        text: item.text,
        streaming: item.streaming,
        durationMs: item.durationMs,
      };
    case "tool":
      return {
        kind: item.kind,
        toolKind: item.toolKind,
        title: item.title,
        status: item.status,
        output: item.output,
        locations: item.locations,
      };
    case "file":
      return {
        kind: item.kind,
        path: item.path,
        change: item.change,
        unifiedDiff: item.unifiedDiff,
      };
    case "plan":
      return { kind: item.kind, entries: item.entries };
    case "permission":
      return {
        kind: item.kind,
        requestId: item.requestId,
        title: item.title,
        detail: item.detail,
        options: item.options,
        resolution: item.resolution,
      };
    case "error":
      return {
        kind: item.kind,
        message: item.message,
        recoverable: item.recoverable,
        raw: item.raw,
      };
    case "notice":
      return {
        kind: item.kind,
        level: item.level,
        message: item.message,
      };
    case "turnSeparator":
      return {
        kind: item.kind,
        stopReason: item.stopReason,
        usage: item.usage,
        durationMs: item.durationMs,
      };
  }
}

function transcriptSnapshot(state: TranscriptState) {
  const summarized = state.items.map(summarizeItem);
  const items =
    summarized.length > 80
      ? [
          ...summarized.slice(0, 20),
          { omitted: summarized.length - 40 },
          ...summarized.slice(-20),
        ]
      : summarized;
  const itemKinds = state.items.reduce<Record<string, number>>(
    (counts, item) => {
      counts[item.kind] = (counts[item.kind] ?? 0) + 1;
      return counts;
    },
    {},
  );
  return {
    lastSeq: state.lastSeq,
    itemsCount: state.items.length,
    itemKinds,
    items,
    turns: state.turns,
    latestPlan: state.latestPlan,
    pendingPermissions: state.pendingPermissions.map((permission) => ({
      requestId: permission.requestId,
      title: permission.title,
    })),
    availableCommands: state.availableCommands,
    session: state.session,
    lastActivityText: state.lastActivityText,
  };
}

describe("transcript reducer", () => {
  test("snapshots every shared fixture scenario", async () => {
    const scenarios = listAvailableScenarios();
    expect(scenarios).toEqual(
      expect.arrayContaining([
        "basic-chat",
        "tool-heavy",
        "permission",
        "markdown-showcase",
        "cjk-paths",
        "crash",
        "long",
      ]),
    );

    for (const scenario of scenarios) {
      const events = await loadScenarioEnvelopes(scenario);
      const state = applySequentialEvents(
        { ...createTranscriptState(TASK_ID), ready: true },
        events,
      );
      expect(state.lastSeq).toBe(events.length);
      expect(transcriptSnapshot(state)).toMatchSnapshot(scenario);
    }
  }, 20_000);

  test("ignores duplicates and waits for missing sequences to be filled", () => {
    const first = envelope(1, {
      type: "notice",
      level: "info",
      message: "first",
    });
    const second = envelope(2, {
      type: "notice",
      level: "info",
      message: "second",
    });
    const third = envelope(3, {
      type: "notice",
      level: "info",
      message: "third",
    });
    const initial = createTranscriptState(TASK_ID);

    expect(reduce(initial, second)).toBe(initial);
    expect(hasSequenceGap(initial, third)).toBe(true);
    const withFirst = reduce(initial, first);
    expect(withFirst.lastSeq).toBe(1);
    expect(reduce(withFirst, first)).toBe(withFirst);
    const withSecond = reduce(withFirst, second);
    expect(withSecond.lastSeq).toBe(2);
    expect(withSecond.items.map((item) => item.id)).toEqual([
      "notice:1",
      "notice:2",
    ]);
  });

  test("sorts pages, de-duplicates, and stops at the first gap", () => {
    const firstPage = [2, 1, 2].map((seq) =>
      envelope(seq, {
        type: "notice",
        level: "info",
        message: `event ${seq}`,
      }),
    );
    const nextPage = [4, 3, 3].map((seq) =>
      envelope(seq, {
        type: "notice",
        level: "info",
        message: `event ${seq}`,
      }),
    );
    const initial = createTranscriptState(TASK_ID);
    const withOneAndTwo = applySequentialEvents(initial, firstPage);
    expect(withOneAndTwo.lastSeq).toBe(2);
    const withGapOnly = applySequentialEvents(withOneAndTwo, [nextPage[0]]);
    expect(withGapOnly.lastSeq).toBe(2);
    const complete = applySequentialEvents(withOneAndTwo, nextPage);
    expect(complete.lastSeq).toBe(4);
    expect(complete.items).toHaveLength(4);
  });

  test("does not mutate the input state", () => {
    const initial = reduce(
      createTranscriptState(TASK_ID),
      envelope(1, {
        type: "notice",
        level: "info",
        message: "immutable",
      }),
    );
    const before = structuredClone(initial);
    const next = reduce(
      initial,
      envelope(2, {
        type: "messageDelta",
        itemId: "message-1",
        text: "hello",
      }),
    );
    expect(initial).toEqual(before);
    expect(next).not.toBe(initial);
    expect(next.items).toHaveLength(2);
  });

  test("derives session metadata, plans, turns, permissions and activity", () => {
    let state = createTranscriptState(TASK_ID);
    const events: TaskEventEnvelope[] = [
      envelope(1, {
        type: "sessionStarted",
        providerSessionId: "session-1",
        models: [
          {
            id: "model-a",
            displayName: "Model A",
            efforts: ["high"],
            isDefault: true,
          },
        ],
        modes: [
          {
            id: "default",
            displayName: "Default",
            description: null,
          },
        ],
        currentModel: "model-a",
        currentMode: "default",
      }),
      envelope(2, {
        type: "commandsAvailable",
        commands: [
          {
            name: "compact",
            description: "Compact context",
            inputHint: null,
          },
        ],
      }),
      envelope(
        3,
        {
          type: "turnStarted",
          turnId: "turn-1",
          content: [{ text: { text: "Implement a reducer" } }],
        },
        "turn-1",
      ),
      envelope(
        4,
        {
          type: "planUpdated",
          entries: [
            {
              content: "Write reducer",
              status: "inProgress",
              priority: "high",
            },
            {
              content: "Write tests",
              status: "pending",
              priority: null,
            },
          ],
        },
        "turn-1",
      ),
      envelope(
        5,
        {
          type: "toolCallStarted",
          itemId: "tool-1",
          kind: "read",
          title: "Read src/state.ts",
          input: { path: "src/state.ts" },
          locations: [{ path: "src/state.ts", line: 1 }],
        },
        "turn-1",
      ),
      envelope(
        6,
        {
          type: "toolCallUpdated",
          itemId: "tool-1",
          status: "completed",
          title: null,
          output: { text: { text: "file contents" } },
          locations: null,
        },
        "turn-1",
      ),
      envelope(
        7,
        {
          type: "permissionRequested",
          requestId: "request-1",
          itemId: "tool-1",
          title: "Run tests",
          detail: "Run the focused test suite",
          options: [
            { id: "allow", label: "Allow", kind: "allowOnce" },
            { id: "deny", label: "Deny", kind: "rejectOnce" },
          ],
        },
        "turn-1",
      ),
      envelope(
        8,
        {
          type: "modelChanged",
          model: "model-b",
        },
        "turn-1",
      ),
      envelope(
        9,
        {
          type: "modeChanged",
          mode: "accept-edits",
        },
        "turn-1",
      ),
      envelope(
        10,
        {
          type: "turnCompleted",
          turnId: "turn-1",
          stopReason: "endTurn",
          usage: { input: 100, output: 20, cached: 10, reasoning: 5 },
          durationMs: 1200,
        },
        "turn-1",
      ),
    ];
    state = applySequentialEvents(state, events);

    expect(state.session).toMatchObject({
      providerSessionId: "session-1",
      currentModel: "model-b",
      currentMode: "accept-edits",
    });
    expect(state.availableCommands.map((command) => command.name)).toEqual([
      "compact",
    ]);
    expect(state.latestPlan).toHaveLength(2);
    expect(state.turns).toEqual([
      {
        id: "turn-1",
        startedAt: BASE_TS + 300,
        completedAt: BASE_TS + 1000,
        stopReason: "endTurn",
        usage: { input: 100, output: 20, cached: 10, reasoning: 5 },
        durationMs: 1200,
      },
    ]);
    expect(state.pendingPermissions).toHaveLength(1);
    expect(state.pendingPermissions[0].requestId).toBe("request-1");
    expect(state.items.some((item) => item.kind === "turnSeparator")).toBe(
      true,
    );
    expect(state.lastActivityText).toContain("本轮完成");

    state = reduce(
      state,
      envelope(
        11,
        {
          type: "permissionResolved",
          requestId: "request-1",
          optionId: "allow",
          byPolicy: false,
        },
        "turn-1",
      ),
    );
    expect(state.pendingPermissions).toHaveLength(0);
    const permission = state.items.find((item) => item.kind === "permission");
    expect(permission?.kind).toBe("permission");
    if (permission?.kind === "permission")
      expect(permission.resolution).toEqual({
        optionId: "allow",
        byPolicy: false,
      });
  });

  test("finalizes open agent and reasoning streaming items on turnCompleted and error", async () => {
    // 1. Cancelled turn without explicit messageDone / reasoningDone
    let cancelled = createTranscriptState(TASK_ID);
    cancelled = applySequentialEvents(cancelled, [
      envelope(
        1,
        {
          type: "turnStarted",
          turnId: "turn-cancel",
          content: [{ text: { text: "list items" } }],
        },
        "turn-cancel",
      ),
      envelope(
        2,
        {
          type: "reasoningDelta",
          itemId: "reason-1",
          text: "planning...",
        },
        "turn-cancel",
      ),
      envelope(
        3,
        {
          type: "messageDelta",
          itemId: "msg-1",
          text: "1. partial output",
        },
        "turn-cancel",
      ),
      envelope(
        4,
        {
          type: "turnCompleted",
          turnId: "turn-cancel",
          stopReason: "cancelled",
          usage: null,
          durationMs: 1200,
        },
        "turn-cancel",
      ),
    ]);

    const reasoning = cancelled.items.find((item) => item.kind === "reasoning");
    const agent = cancelled.items.find((item) => item.kind === "agent");
    expect(reasoning?.kind === "reasoning" && reasoning.streaming).toBe(false);
    expect(agent?.kind === "agent" && agent.streaming).toBe(false);
    expect(cancelled.lastActivityText).toContain("本轮已取消");

    // 2. Process crash / error event without explicit done events
    let errored = createTranscriptState(TASK_ID);
    errored = applySequentialEvents(errored, [
      envelope(
        1,
        {
          type: "turnStarted",
          turnId: "turn-err",
          content: [{ text: { text: "analyze logs" } }],
        },
        "turn-err",
      ),
      envelope(
        2,
        {
          type: "messageDelta",
          itemId: "msg-err",
          text: "reading log...",
        },
        "turn-err",
      ),
      envelope(
        3,
        {
          type: "error",
          message: "process exited",
          recoverable: true,
          raw: null,
        },
        "turn-err",
      ),
    ]);
    const errAgent = errored.items.find((item) => item.kind === "agent");
    expect(errAgent?.kind === "agent" && errAgent.streaming).toBe(false);

    // 3. Seeded mock tasks task-cancelled & task-failed leave no streaming items
    const { createMockApi } = await import("../lib/ipc/mock");
    const mockApi = createMockApi({ speed: 1000 });
    for (const seededId of ["task-cancelled", "task-failed"]) {
      const seededEvents = await mockApi.taskEvents(seededId, 0, 100);
      const seededState = applySequentialEvents(
        createTranscriptState(seededId),
        seededEvents,
      );
      const openStreaming = seededState.items.filter(
        (item) =>
          (item.kind === "agent" || item.kind === "reasoning") &&
          item.streaming,
      );
      expect(openStreaming).toEqual([]);
    }
  });

  test("tracks contextUpdated snapshot and cumulative tokenTotals across multiple turns", () => {
    let state = createTranscriptState(TASK_ID);
    state = applySequentialEvents(state, [
      envelope(
        1,
        {
          type: "contextUpdated",
          usedTokens: 10148,
          contextWindow: 512000,
          instructionsTokens: 2400,
          lastUsage: null,
        },
        "turn-1",
      ),
      envelope(
        2,
        {
          type: "turnCompleted",
          turnId: "turn-1",
          stopReason: "endTurn",
          usage: { input: 30671, output: 302, cached: 16167, reasoning: 91 },
          durationMs: 2500,
        },
        "turn-1",
      ),
      envelope(
        3,
        {
          type: "contextUpdated",
          usedTokens: 42000,
          contextWindow: 512000,
          instructionsTokens: null,
          lastUsage: { input: 20278, output: 133, cached: 8022, reasoning: 69 },
        },
        "turn-2",
      ),
      envelope(
        4,
        {
          type: "turnCompleted",
          turnId: "turn-2",
          stopReason: "endTurn",
          usage: { input: 20278, output: 133, cached: 8022, reasoning: 69 },
          durationMs: 1800,
        },
        "turn-2",
      ),
    ]);

    expect(state.contextWindow).toEqual({
      usedTokens: 42000,
      contextWindow: 512000,
      instructionsTokens: null,
      lastUsage: { input: 20278, output: 133, cached: 8022, reasoning: 69 },
    });
    expect(state.tokenTotals).toEqual({
      totalInput: 50949,
      totalCached: 24189,
      totalOutput: 435,
      totalReasoning: 160,
    });
  });

  test.each(["error", "cancelled", "endTurn", "crash"] as const)(
    "settles pending and running tools on %s without restarting them on a late delta",
    (stop) => {
      const tool: TaskEvent = {
        type: "toolCallStarted",
        itemId: "running",
        kind: "execute",
        title: "pnpm check",
        input: null,
        locations: [],
      };
      const delta = {
        type: "toolCallUpdated",
        itemId: "running",
        status: "inProgress",
        title: null,
        output: { terminal: { output: "partial", exitCode: null } },
        locations: null,
      } as const;
      const terminal: TaskEvent =
        stop === "crash"
          ? {
              type: "error",
              message: "Process exited",
              recoverable: true,
              raw: null,
            }
          : {
              type: "turnCompleted",
              turnId: "turn-1",
              stopReason: stop,
              usage: null,
              durationMs: 80,
            };
      const state = applySequentialEvents(createTranscriptState(TASK_ID), [
        envelope(1, tool, "turn-1"),
        envelope(2, { ...tool, itemId: "pending" }, "turn-1"),
        envelope(3, delta, "turn-1"),
        envelope(4, terminal, "turn-1"),
        envelope(5, delta, "turn-1"),
      ]);
      const status = stop === "endTurn" ? "completed" : "failed";
      expect(state.items.filter(({ kind }) => kind === "tool")).toMatchObject([
        {
          itemId: "running",
          status,
          ts: envelope(1, tool, "turn-1").ts,
          output: delta.output,
        },
        { itemId: "pending", status },
      ]);
    },
  );
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeNoticeEnvelopes(
  taskId: string,
  fromSeq: number,
  toSeq: number,
  prefix = "msg",
): TaskEventEnvelope[] {
  const list: TaskEventEnvelope[] = [];
  for (let seq = fromSeq; seq <= toSeq; seq += 1) {
    list.push({
      taskId,
      seq,
      ts: BASE_TS + seq * 10,
      turnId: null,
      event: {
        type: "notice",
        level: "info",
        message: `${prefix}-${seq}`,
      },
    });
  }
  return list;
}

describe("transcript store resetTask atomic offscreen reload", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("rebuilds multi-page existing tasks offscreen atomically without clearing or exposing partial pages, then catches up live events", async () => {
    const taskId = "task-atomic-reload-live";
    let emitLiveEvent: ((env: TaskEventEnvelope) => void) | undefined;
    const origOnTaskEvent = api.onTaskEvent.bind(api);
    vi.spyOn(api, "onTaskEvent").mockImplementation((handler) => {
      emitLiveEvent = handler;
      return origOnTaskEvent(handler);
    });

    const initialEvents = makeNoticeEnvelopes(taskId, 1, 5, "initial");
    const initialState = applySequentialEvents(
      createTranscriptState(taskId),
      initialEvents,
    );
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [taskId]: { ...initialState, loading: false, ready: true, error: null },
      },
    }));

    const page1 = deferred<TaskEventEnvelope[]>();
    const page2 = deferred<TaskEventEnvelope[]>();
    const catchUpPage = deferred<TaskEventEnvelope[]>();
    const observedSeqs: number[] = [];
    const unsubscribe = useTranscriptStore.subscribe((store) => {
      const current = store.tasks[taskId];
      if (current) observedSeqs.push(current.lastSeq);
    });

    const taskEventsSpy = vi
      .spyOn(api, "taskEvents")
      .mockImplementation((id, afterSeq) => {
        if (id !== taskId) return Promise.resolve([]);
        if (afterSeq === 0) return page1.promise;
        if (afterSeq === 1000) return page2.promise;
        if (afterSeq === 1500) return catchUpPage.promise;
        return Promise.resolve([]);
      });

    try {
      const resetPromise = useTranscriptStore.getState().resetTask(taskId);

      // Must NOT flash empty or skeleton while page 1 is inflight.
      const beforePage1 = useTranscriptStore.getState().tasks[taskId];
      expect(beforePage1?.items).toHaveLength(5);
      expect(beforePage1?.loading).toBe(false);
      expect(beforePage1?.ready).toBe(true);

      // Resolve page 1 (1..1000): store must still retain original 5 items and NEVER expose partial 1000.
      page1.resolve(makeNoticeEnvelopes(taskId, 1, 1000, "reloaded"));
      await vi.waitFor(() =>
        expect(taskEventsSpy).toHaveBeenCalledWith(taskId, 1000, 1000),
      );
      const afterPage1 = useTranscriptStore.getState().tasks[taskId];
      expect(afterPage1?.lastSeq).toBe(5);
      expect(afterPage1?.items).toHaveLength(5);

      // Simulate a live event arriving while page 2 is still loading.
      expect(emitLiveEvent).toBeDefined();
      emitLiveEvent?.({
        taskId,
        seq: 1501,
        ts: BASE_TS + 15010,
        turnId: null,
        event: {
          type: "notice",
          level: "info",
          message: "live-1501",
        },
      });

      // Resolve page 2 (1001..1500): store swaps atomically straight from 5 -> 1500.
      page2.resolve(makeNoticeEnvelopes(taskId, 1001, 1500, "reloaded"));
      await resetPromise;

      expect(observedSeqs).not.toContain(0);
      expect(observedSeqs).not.toContain(1000);
      expect(useTranscriptStore.getState().tasks[taskId]?.lastSeq).toBe(1500);
      expect(useTranscriptStore.getState().tasks[taskId]?.items).toHaveLength(
        1500,
      );

      // Catch-up load must automatically fetch from new lastSeq (1500) and apply live event 1501.
      await vi.waitFor(() =>
        expect(taskEventsSpy).toHaveBeenCalledWith(taskId, 1500, 1000),
      );
      catchUpPage.resolve(makeNoticeEnvelopes(taskId, 1501, 1501, "live"));
      await vi.waitFor(() =>
        expect(useTranscriptStore.getState().tasks[taskId]?.lastSeq).toBe(1501),
      );
      expect(useTranscriptStore.getState().tasks[taskId]?.ready).toBe(true);
      expect(useTranscriptStore.getState().tasks[taskId]?.items).toHaveLength(
        1501,
      );
    } finally {
      unsubscribe();
    }
  });

  test("preserves existing content on offscreen reload error while keeping empty-task skeleton/error behavior", async () => {
    const existingTaskId = "task-atomic-reload-error-existing";
    const emptyTaskId = "task-atomic-reload-error-empty";
    const seeded = applySequentialEvents(
      createTranscriptState(existingTaskId),
      makeNoticeEnvelopes(existingTaskId, 1, 3, "keep"),
    );
    useTranscriptStore.setState((store) => ({
      tasks: {
        ...store.tasks,
        [existingTaskId]: {
          ...seeded,
          loading: false,
          ready: true,
          error: null,
        },
      },
    }));

    const taskEventsSpy = vi
      .spyOn(api, "taskEvents")
      .mockRejectedValueOnce(new Error("sync network error"))
      .mockRejectedValueOnce(new Error("initial load error"))
      .mockResolvedValueOnce(
        makeNoticeEnvelopes(existingTaskId, 4, 4, "retry"),
      );

    // Existing task error keeps original items readable and allows retry.
    await useTranscriptStore.getState().resetTask(existingTaskId);
    const failedExisting = useTranscriptStore.getState().tasks[existingTaskId];
    expect(failedExisting?.items).toHaveLength(3);
    expect(failedExisting?.lastSeq).toBe(3);
    expect(failedExisting?.error).toContain("sync network error");

    // Empty task error keeps empty state with error.
    await useTranscriptStore.getState().resetTask(emptyTaskId);
    const failedEmpty = useTranscriptStore.getState().tasks[emptyTaskId];
    expect(failedEmpty?.items).toHaveLength(0);
    expect(failedEmpty?.ready).toBe(false);
    expect(failedEmpty?.error).toContain("initial load error");

    // Retrying the existing task clears the error and fetches incremental events.
    useTranscriptStore.getState().retry(existingTaskId);
    await vi.waitFor(() =>
      expect(useTranscriptStore.getState().tasks[existingTaskId]?.lastSeq).toBe(
        4,
      ),
    );
    expect(useTranscriptStore.getState().tasks[existingTaskId]?.error).toBe(
      null,
    );
    expect(taskEventsSpy).toHaveBeenCalledTimes(3);
  });

  test("initial multi-page ensureTask accumulates all pages atomically before exposing ready state", async () => {
    const taskId = "task-cold-multipage-atomic";
    const page1 = deferred<TaskEventEnvelope[]>();
    const page2 = deferred<TaskEventEnvelope[]>();
    const page3 = deferred<TaskEventEnvelope[]>();
    const observedSeqs: number[] = [];

    const unsubscribe = useTranscriptStore.subscribe((store) => {
      const current = store.tasks[taskId];
      if (current) observedSeqs.push(current.lastSeq);
    });

    const taskEventsSpy = vi
      .spyOn(api, "taskEvents")
      .mockImplementation((id, afterSeq) => {
        if (id !== taskId) return Promise.resolve([]);
        if (afterSeq === 0) return page1.promise;
        if (afterSeq === 1000) return page2.promise;
        if (afterSeq === 2000) return page3.promise;
        return Promise.resolve([]);
      });

    try {
      useTranscriptStore.getState().ensureTask(taskId);
      await vi.waitFor(() =>
        expect(taskEventsSpy).toHaveBeenCalledWith(taskId, 0, 1000),
      );

      // Page 1 resolves: must NOT expose partial 1000-event snapshot yet.
      page1.resolve(makeNoticeEnvelopes(taskId, 1, 1000, "cold"));
      await vi.waitFor(() =>
        expect(taskEventsSpy).toHaveBeenCalledWith(taskId, 1000, 1000),
      );
      expect(useTranscriptStore.getState().tasks[taskId]?.lastSeq).toBe(0);
      expect(useTranscriptStore.getState().tasks[taskId]?.ready).toBe(false);

      // Page 2 resolves: still buffered offscreen while page 3 loads.
      page2.resolve(makeNoticeEnvelopes(taskId, 1001, 2000, "cold"));
      await vi.waitFor(() =>
        expect(taskEventsSpy).toHaveBeenCalledWith(taskId, 2000, 1000),
      );
      expect(useTranscriptStore.getState().tasks[taskId]?.lastSeq).toBe(0);
      expect(useTranscriptStore.getState().tasks[taskId]?.ready).toBe(false);

      // Final page resolves: commits all 2400 events atomically with ready: true.
      page3.resolve(makeNoticeEnvelopes(taskId, 2001, 2400, "cold"));
      await vi.waitFor(() =>
        expect(useTranscriptStore.getState().tasks[taskId]?.ready).toBe(true),
      );

      const finalState = useTranscriptStore.getState().tasks[taskId];
      expect(finalState?.lastSeq).toBe(2400);
      expect(finalState?.items).toHaveLength(2400);
      expect(observedSeqs).not.toContain(1000);
      expect(observedSeqs).not.toContain(2000);
    } finally {
      unsubscribe();
    }
  });

  test("isolates reused reasoning, agent, and tool itemIds across turns after session resume", () => {
    const events: TaskEventEnvelope[] = [
      envelope(
        1,
        {
          type: "turnStarted",
          turnId: "turn-1",
          content: [{ text: { text: "拉取分支" } }],
        },
        "turn-1",
      ),
      envelope(
        2,
        { type: "reasoningDelta", itemId: "pi-think-1-0", text: "第一轮思考" },
        "turn-1",
      ),
      envelope(
        3,
        { type: "reasoningDone", itemId: "pi-think-1-0", durationMs: 800 },
        "turn-1",
      ),
      envelope(
        4,
        { type: "messageDelta", itemId: "pi-msg-1-1", text: "第一轮完成" },
        "turn-1",
      ),
      envelope(5, { type: "messageDone", itemId: "pi-msg-1-1" }, "turn-1"),
      envelope(
        6,
        {
          type: "turnCompleted",
          turnId: "turn-1",
          stopReason: "endTurn",
          usage: null,
          durationMs: 1500,
        },
        "turn-1",
      ),
      // Idle reclaim notice followed by a resumed turn reusing the exact same itemIds
      envelope(
        7,
        {
          type: "notice",
          level: "info",
          message: "会话空闲超过 30 分钟，已自动回收释放资源",
        },
        null,
      ),
      envelope(
        8,
        {
          type: "turnStarted",
          turnId: "turn-2",
          content: [{ text: { text: "重新拉取" } }],
        },
        "turn-2",
      ),
      envelope(
        9,
        { type: "reasoningDelta", itemId: "pi-think-1-0", text: "第二轮思考" },
        "turn-2",
      ),
      envelope(
        10,
        { type: "messageDelta", itemId: "pi-msg-1-1", text: "第二轮回复" },
        "turn-2",
      ),
    ];

    const state = applySequentialEvents(
      { ...createTranscriptState(TASK_ID), ready: true },
      events,
    );

    const reasonings = state.items.filter((item) => item.kind === "reasoning");
    expect(reasonings).toHaveLength(2);
    expect(reasonings[0]).toMatchObject({
      turnId: "turn-1",
      text: "第一轮思考",
      streaming: false,
      durationMs: 800,
    });
    expect(reasonings[1]).toMatchObject({
      turnId: "turn-2",
      text: "第二轮思考",
      streaming: true,
    });

    const agents = state.items.filter((item) => item.kind === "agent");
    expect(agents).toHaveLength(2);
    expect(agents[0]).toMatchObject({
      turnId: "turn-1",
      text: "第一轮完成",
      streaming: false,
    });
    expect(agents[1]).toMatchObject({
      turnId: "turn-2",
      text: "第二轮回复",
      streaming: true,
    });
  });

  test("nests child tool calls under parent subagent items, updates them in place, and settles on turnCompleted", () => {
    const events: TaskEventEnvelope[] = [
      envelope(
        1,
        {
          type: "turnStarted",
          turnId: "turn-1",
          content: [{ text: { text: "Inspect auth via subagent" } }],
        },
        "turn-1",
      ),
      envelope(
        2,
        {
          type: "toolCallStarted",
          itemId: "sub-1",
          kind: "subagent",
          title: "Explore: Find auth middleware",
          input: { subagent_type: "Explore", prompt: "Search auth middleware" },
          locations: [],
        },
        "turn-1",
      ),
      envelope(
        3,
        {
          type: "toolCallStarted",
          itemId: "child-grep",
          kind: "search",
          title: "Grep: verify_jwt",
          input: { pattern: "verify_jwt" },
          locations: [],
          parentItemId: "sub-1",
        },
        "turn-1",
      ),
      envelope(
        4,
        {
          type: "toolCallUpdated",
          itemId: "child-grep",
          status: "completed",
          title: null,
          output: { text: { text: "src/auth.rs:42" } },
          locations: [{ path: "src/auth.rs", line: 42 }],
        },
        "turn-1",
      ),
      envelope(
        5,
        {
          type: "toolCallStarted",
          itemId: "child-read",
          kind: "read",
          title: "Read: src/auth.rs",
          input: { file_path: "src/auth.rs" },
          locations: [{ path: "src/auth.rs", line: 1 }],
          parentItemId: "sub-1",
        },
        "turn-1",
      ),
    ];

    const mid = applySequentialEvents(
      { ...createTranscriptState(TASK_ID), ready: true },
      events,
    );
    const topTools = mid.items.filter((item) => item.kind === "tool");
    expect(topTools).toHaveLength(1);
    expect(topTools[0]).toMatchObject({
      itemId: "sub-1",
      toolKind: "subagent",
      status: "inProgress",
    });
    expect(topTools[0].children).toHaveLength(2);
    expect(topTools[0].children?.[0]).toMatchObject({
      itemId: "child-grep",
      status: "completed",
      output: { text: { text: "src/auth.rs:42" } },
    });
    expect(topTools[0].children?.[1]).toMatchObject({
      itemId: "child-read",
      status: "pending",
    });

    // Cross-turn child event attaches to the same subagent card and turnCompleted settles remaining children.
    const finished = applySequentialEvents(mid, [
      envelope(
        6,
        {
          type: "turnCompleted",
          turnId: "turn-1",
          stopReason: "endTurn",
          usage: null,
          durationMs: 1200,
        },
        "turn-1",
      ),
    ]);
    const settledTool = finished.items.find((item) => item.kind === "tool");
    expect(settledTool?.kind === "tool" && settledTool.status).toBe(
      "completed",
    );
    expect(
      settledTool?.kind === "tool" && settledTool.children?.[1].status,
    ).toBe("completed");
  });

  test("folds turnSteered into an info notice attached to the active turn without closing streams or creating a turn", () => {
    const mid = applySequentialEvents(createTranscriptState(TASK_ID), [
      envelope(
        1,
        {
          type: "turnStarted",
          turnId: "turn-1",
          content: [{ text: { text: "先排查构建失败" } }],
        },
        "turn-1",
      ),
      envelope(
        2,
        {
          type: "messageDelta",
          itemId: "msg-1",
          text: "正在查看日志",
        },
        "turn-1",
      ),
      envelope(
        3,
        {
          type: "turnSteered",
          text: "只改前端，不要改后端接口",
        },
        "turn-1",
      ),
    ]);

    expect(mid.turns).toHaveLength(1);
    expect(mid.turns[0]).toMatchObject({
      id: "turn-1",
      stopReason: null,
    });
    const agent = mid.items.find((item) => item.kind === "agent");
    expect(agent?.kind === "agent" && agent.streaming).toBe(true);

    const steered = mid.items.find((item) => item.id === "steer:3");
    expect(steered).toMatchObject({
      kind: "notice",
      level: "info",
      turnId: "turn-1",
      message: "已接收本轮追加 · 只改前端，不要改后端接口",
    });
    expect(mid.lastActivityText).toContain("只改前端，不要改后端接口");
  });

  test("mockApi taskSteeringTurn/taskSteer enforce provider support, turn match, blocking state, and search indexing", async () => {
    const { createMockApi } = await import("../lib/ipc/mock");
    const mockApi = createMockApi({ speed: 0.25 });

    // Supported provider (`codex`): steerable while running, rejects stale/slash/blank, emits turnSteered.
    const codexTask = await mockApi.taskCreate({
      workspaceId: "ws-erow-api",
      provider: "codex",
      model: null,
      mode: null,
      effort: null,
      approvalPolicy: "ask",
      useWorktree: false,
      title: "Codex Steering Mock",
      initialPrompt: [{ text: { text: "/mock basic-chat 排查前端样式" } }],
    });
    const activeTurnId = await mockApi.taskSteeringTurn(codexTask.id);
    expect(activeTurnId).toBeTruthy();
    if (!activeTurnId) throw new Error("Expected active steerable turn");

    await expect(
      mockApi.taskSteer(codexTask.id, "stale-turn", "只改按钮"),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      mockApi.taskSteer(codexTask.id, activeTurnId, "/compact"),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      mockApi.taskSteer(codexTask.id, activeTurnId, "   "),
    ).rejects.toMatchObject({ code: "conflict" });

    await mockApi.taskSteer(codexTask.id, activeTurnId, "只改按钮样式和文案");

    const events = await mockApi.taskEvents(codexTask.id, 0, 100);
    const turnStarts = events.filter((e) => e.event.type === "turnStarted");
    const steers = events.filter((e) => e.event.type === "turnSteered");
    expect(turnStarts).toHaveLength(1);
    expect(steers).toHaveLength(1);
    expect(steers[0]).toMatchObject({
      turnId: activeTurnId,
      event: { type: "turnSteered", text: "只改按钮样式和文案" },
    });

    const updatedCodex = await mockApi.taskGet(codexTask.id);
    expect(updatedCodex.lastActivity).toBe("只改按钮样式和文案");

    // Cancel clears steering eligibility immediately.
    await mockApi.taskCancel(codexTask.id);
    expect(await mockApi.taskSteeringTurn(codexTask.id)).toBeNull();
    await expect(
      mockApi.taskSteer(codexTask.id, activeTurnId, "取消后再追加"),
    ).rejects.toMatchObject({ code: "conflict" });

    // Unsupported provider (`agy`) is never steerable.
    const agyTask = await mockApi.taskCreate({
      workspaceId: "ws-braid",
      provider: "agy",
      model: null,
      mode: null,
      effort: null,
      approvalPolicy: "ask",
      useWorktree: false,
      title: "Agy Non-Steerable Mock",
      initialPrompt: [{ text: { text: "/mock basic-chat 常规任务" } }],
    });
    expect(await mockApi.taskSteeringTurn(agyTask.id)).toBeNull();
    await mockApi.taskCancel(agyTask.id);
  });

  test("copy-on-write preserves immutability and reuses unchanged references on streaming deltas", () => {
    const seedEvents: TaskEventEnvelope[] = [];
    let seq = 0;
    const push = (event: TaskEvent, turnId: string | null) => {
      seq += 1;
      seedEvents.push(envelope(seq, event, turnId));
    };

    push(
      {
        type: "sessionStarted",
        providerSessionId: "sess-cow",
        models: [
          {
            id: "m1",
            displayName: "Model 1",
            efforts: [],
            isDefault: true,
          },
        ],
        modes: [{ id: "default", displayName: "Default", description: null }],
        currentModel: "m1",
        currentMode: "default",
      },
      null,
    );
    push(
      {
        type: "commandsAvailable",
        commands: [
          { name: "compact", description: "Compact", inputHint: null },
        ],
      },
      null,
    );

    // Seed 120 completed turns plus an active 121st turn with an existing streaming message.
    for (let i = 1; i <= 120; i += 1) {
      const turnId = `turn-${i}`;
      push(
        {
          type: "turnStarted",
          turnId,
          content: [{ text: { text: `Prompt ${i}` } }],
        },
        turnId,
      );
      push(
        {
          type: "toolCallStarted",
          itemId: `tool-${i}`,
          kind: "read",
          title: `Read file-${i}.ts`,
          input: { path: `src/file-${i}.ts` },
          locations: [{ path: `src/file-${i}.ts`, line: 1 }],
        },
        turnId,
      );
      push(
        {
          type: "toolCallUpdated",
          itemId: `tool-${i}`,
          status: "completed",
          title: null,
          output: { text: { text: "ok" } },
          locations: null,
        },
        turnId,
      );
      push(
        {
          type: "messageDelta",
          itemId: `msg-${i}`,
          text: `Reply ${i}`,
        },
        turnId,
      );
      push(
        {
          type: "turnCompleted",
          turnId,
          stopReason: "endTurn",
          usage: { input: 100, output: 50, cached: 10, reasoning: 0 },
          durationMs: 250,
        },
        turnId,
      );
    }

    push(
      {
        type: "turnStarted",
        turnId: "turn-121",
        content: [{ text: { text: "Prompt 121" } }],
      },
      "turn-121",
    );
    push(
      {
        type: "reasoningDelta",
        itemId: "reason-121",
        text: "Thinking",
      },
      "turn-121",
    );
    push(
      {
        type: "messageDelta",
        itemId: "msg-121",
        text: "Streaming ",
      },
      "turn-121",
    );

    const before = applySequentialEvents(
      createTranscriptState(TASK_ID),
      seedEvents,
    );
    const beforeItemsLen = before.items.length;
    const beforeAgent = before.items[beforeItemsLen - 1];
    expect(beforeAgent.kind).toBe("agent");
    expect(before.userPromptHistory).toHaveLength(121);
    expect(before.turns).toHaveLength(121);

    // Updating an existing messageDelta must NOT mutate `before` and must reuse
    // `index`, `toolByRawItemId`, `childToolParent`, `turns`, `userPromptHistory`,
    // `availableCommands`, `latestPlan`, `pendingPermissions`, `pendingQuestions`,
    // `session`, `contextWindow`, `tokenTotals`, and all untouched historical items.
    const afterDelta = reduce(
      before,
      envelope(
        before.lastSeq + 1,
        {
          type: "messageDelta",
          itemId: "msg-121",
          text: "more text",
        },
        "turn-121",
      ),
    );

    expect(afterDelta).not.toBe(before);
    expect(afterDelta.items).not.toBe(before.items);
    expect(afterDelta.items[beforeItemsLen - 1]).not.toBe(beforeAgent);
    expect(beforeAgent.kind === "agent" ? beforeAgent.text : "").toBe(
      "Streaming ",
    );
    const afterAgent = afterDelta.items[beforeItemsLen - 1];
    expect(afterAgent.kind === "agent" ? afterAgent.text : "").toBe(
      "Streaming more text",
    );
    expect(before.lastSeq).toBe(seq);
    expect(afterDelta.lastSeq).toBe(seq + 1);

    // Historical item references are preserved verbatim.
    expect(afterDelta.items[0]).toBe(before.items[0]);
    expect(afterDelta.items[beforeItemsLen - 2]).toBe(
      before.items[beforeItemsLen - 2],
    );

    // Unchanged dictionaries/arrays/objects keep exact reference identity.
    expect(afterDelta.index).toBe(before.index);
    expect(afterDelta.toolByRawItemId).toBe(before.toolByRawItemId);
    expect(afterDelta.childToolParent).toBe(before.childToolParent);
    expect(afterDelta.turns).toBe(before.turns);
    expect(afterDelta.userPromptHistory).toBe(before.userPromptHistory);
    expect(afterDelta.availableCommands).toBe(before.availableCommands);
    expect(afterDelta.latestPlan).toBe(before.latestPlan);
    expect(afterDelta.pendingPermissions).toBe(before.pendingPermissions);
    expect(afterDelta.pendingQuestions).toBe(before.pendingQuestions);
    expect(afterDelta.session).toBe(before.session);
    expect(afterDelta.contextWindow).toBe(before.contextWindow);
    expect(afterDelta.tokenTotals).toBe(before.tokenTotals);

    // Updating an existing reasoningDelta also preserves `index` and unrelated collections.
    const afterReasoning = reduce(
      afterDelta,
      envelope(
        afterDelta.lastSeq + 1,
        {
          type: "reasoningDelta",
          itemId: "reason-121",
          text: " harder",
        },
        "turn-121",
      ),
    );
    expect(afterReasoning.index).toBe(afterDelta.index);
    expect(afterReasoning.toolByRawItemId).toBe(afterDelta.toolByRawItemId);
    expect(afterReasoning.turns).toBe(afterDelta.turns);
    expect(afterReasoning.userPromptHistory).toBe(afterDelta.userPromptHistory);

    // Appending a brand-new item clones `index` without mutating the old index,
    // while still reusing `toolByRawItemId`, `turns`, and `userPromptHistory`.
    const afterNewItem = reduce(
      afterReasoning,
      envelope(
        afterReasoning.lastSeq + 1,
        {
          type: "messageDelta",
          itemId: "msg-121-second",
          text: "Second bubble",
        },
        "turn-121",
      ),
    );
    expect(afterNewItem.index).not.toBe(afterReasoning.index);
    expect(
      afterReasoning.index["agent:turn-121:msg-121-second"],
    ).toBeUndefined();
    expect(afterNewItem.index["agent:turn-121:msg-121-second"]).toBe(
      afterReasoning.items.length,
    );
    expect(afterNewItem.toolByRawItemId).toBe(afterReasoning.toolByRawItemId);
    expect(afterNewItem.turns).toBe(afterReasoning.turns);
    expect(afterNewItem.userPromptHistory).toBe(
      afterReasoning.userPromptHistory,
    );

    // Duplicate prompt text does not allocate a new userPromptHistory array.
    const afterDupPrompt = reduce(
      afterNewItem,
      envelope(
        afterNewItem.lastSeq + 1,
        {
          type: "turnStarted",
          turnId: "turn-122",
          content: [{ text: { text: "Prompt 121" } }],
        },
        "turn-122",
      ),
    );
    expect(afterDupPrompt.userPromptHistory).toBe(
      afterNewItem.userPromptHistory,
    );
    expect(afterDupPrompt.turns).not.toBe(afterNewItem.turns);
    expect(afterNewItem.turns).toHaveLength(121);
    expect(afterDupPrompt.turns).toHaveLength(122);

    // Distinct prompt text clones userPromptHistory immutably.
    const afterDistinctPrompt = reduce(
      afterDupPrompt,
      envelope(
        afterDupPrompt.lastSeq + 1,
        {
          type: "turnStarted",
          turnId: "turn-123",
          content: [{ text: { text: "Prompt 123" } }],
        },
        "turn-123",
      ),
    );
    expect(afterDistinctPrompt.userPromptHistory).not.toBe(
      afterDupPrompt.userPromptHistory,
    );
    expect(afterDupPrompt.userPromptHistory).toHaveLength(121);
    expect(afterDistinctPrompt.userPromptHistory).toHaveLength(122);
    expect(afterDistinctPrompt.userPromptHistory.at(-1)).toBe("Prompt 123");
  });
});
