import type { TaskEvent, TaskEventEnvelope } from "@braid/protocol-ts";
import { describe, expect, test } from "vitest";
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
