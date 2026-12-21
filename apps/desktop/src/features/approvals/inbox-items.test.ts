import type {
  PendingApproval,
  PendingQuestion,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import { afterEach, describe, expect, test } from "vitest";
import { useApprovalsStore } from "../../stores/approvals";
import {
  DEFAULT_ATTENTION_PREFS,
  DEFAULT_STALL_THRESHOLD_MS,
  SNOOZE_15M_MS,
  useAttentionPrefsStore,
} from "../../stores/attention-prefs";
import { useQuestionsStore } from "../../stores/questions";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  approvalInboxItemId,
  buildInboxItems,
  filterInboxItems,
  jumpToNextAttentionTask,
  pickNextAttentionItem,
  questionInboxItemId,
  taskInboxItemId,
} from "./inbox-items";

const NOW = 1_800_000_000_000;

const workspaces: Workspace[] = [
  {
    id: "ws-braid",
    name: "Braid",
    path: "/proj/braid",
    isGit: true,
    defaultProvider: "agy",
    pinned: false,
    archived: false,
    createdAt: NOW - 10_000_000,
  },
  {
    id: "ws-api",
    name: "erow-api",
    path: "/proj/erow-api",
    isGit: true,
    defaultProvider: "codex",
    pinned: false,
    archived: false,
    createdAt: NOW - 9_000_000,
  },
];

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    workspaceId: "ws-braid",
    title: `Task ${overrides.id}`,
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "high",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "/proj/braid",
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: NOW - 600_000,
    updatedAt: NOW - 100_000,
    lastEventSeq: 3,
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<PendingApproval> & { taskId: string; requestId: string },
): PendingApproval {
  return {
    taskTitle: `Task ${overrides.taskId}`,
    provider: "agy",
    title: "Run command: pnpm test",
    detail: null,
    options: [
      { id: "allow", label: "Allow", kind: "allowOnce" },
      { id: "deny", label: "Deny", kind: "rejectOnce" },
    ],
    requestedAt: NOW - 120_000,
    ...overrides,
  };
}

function makeQuestion(
  overrides: Partial<PendingQuestion> & { taskId: string; requestId: string },
): PendingQuestion {
  return {
    taskTitle: `Task ${overrides.taskId}`,
    provider: "codex",
    itemId: null,
    title: "Select deploy target",
    mode: "blockingRpc",
    questions: [
      {
        id: "env",
        header: "Env",
        prompt: "Which environment?",
        options: [
          {
            id: "staging",
            label: "Staging",
            description: null,
            recommended: true,
          },
        ],
        allowOther: false,
        multiSelect: false,
        isSecret: false,
      },
    ],
    requestedAt: NOW - 90_000,
    ...overrides,
  };
}

afterEach(() => {
  useApprovalsStore.getState().reset();
  useQuestionsStore.getState().reset();
  useAttentionPrefsStore.getState().reset();
  useTasksStore.setState({ tasks: [], ready: false });
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
  useTranscriptStore.setState({ tasks: {} });
  useUiStore.setState({ view: "main", selectedTaskId: null });
});

describe("buildInboxItems unified aggregation", () => {
  test("aggregates and orders all 5 attention categories with activity summaries and wait durations", () => {
    const taskApproval = makeTask({
      id: "t-approval",
      title: "Migrate DB",
      status: "awaitingApproval",
      updatedAt: NOW - 60_000,
    });
    const taskQuestion = makeTask({
      id: "t-question",
      title: "Release Strategy",
      provider: "codex",
      workspaceId: "ws-api",
      status: "running",
      updatedAt: NOW - 900_000, // Blocked by question, so must NOT also emit stalled
    });
    const taskFailed = makeTask({
      id: "t-failed",
      title: "Analyze Slow Queries",
      provider: "codex",
      workspaceId: "ws-api",
      status: "failed",
      unread: true,
      updatedAt: NOW - 45_000,
      lastActivity: "ECONNREFUSED 127.0.0.1:5432",
    });
    const taskDisconnected = makeTask({
      id: "t-disc-unread",
      title: "Remote Build",
      status: "disconnected",
      unread: true,
      updatedAt: NOW - 80_000,
    });
    const taskIdleDisconnected = makeTask({
      id: "t-disc-reclaimed",
      title: "Old Reclaimed Session",
      status: "disconnected",
      unread: false,
      updatedAt: NOW - 900_000,
    });
    const taskStalled = makeTask({
      id: "t-stalled",
      title: "Refactor Virtualizer",
      status: "running",
      updatedAt: NOW - DEFAULT_STALL_THRESHOLD_MS - 30_000,
    });
    const taskFreshRunning = makeTask({
      id: "t-fresh-running",
      title: "Active Runner",
      status: "running",
      updatedAt: NOW - 60_000, // Under 5-minute stall threshold
    });
    const taskCompleted = makeTask({
      id: "t-completed",
      title: "OTP Login Flow",
      status: "idle",
      unread: true,
      updatedAt: NOW - 30_000,
      diffStats: { files: 3, additions: 42, deletions: 8 },
    });
    const taskArchived = makeTask({
      id: "t-archived",
      title: "Archived Failed",
      status: "failed",
      unread: true,
      archived: true,
    });

    const stalledTranscript = createTranscriptState("t-stalled");
    stalledTranscript.lastActivityText = "Running vitest src/list.test.ts";

    const completedTranscript = createTranscriptState("t-completed");
    completedTranscript.lastActivityText = "Updated login and OTP validators";
    completedTranscript.latestPlan = [
      { content: "Add OTP validator", priority: "high", status: "completed" },
      { content: "Write unit tests", priority: "medium", status: "completed" },
      { content: "Update docs", priority: "low", status: "inProgress" },
    ];

    const aggregation = buildInboxItems({
      approvals: [
        makeApproval({
          taskId: "t-approval",
          requestId: "r-1",
          requestedAt: NOW - 180_000,
        }),
      ],
      questions: [
        makeQuestion({
          taskId: "t-question",
          requestId: "q-1",
          mode: "blockingRpc",
          requestedAt: NOW - 120_000,
        }),
        makeQuestion({
          taskId: "t-fresh-running",
          requestId: "q-nonblock",
          mode: "promptReply", // Non-blocking must be ignored
          requestedAt: NOW - 30_000,
        }),
      ],
      tasks: [
        taskApproval,
        taskQuestion,
        taskFailed,
        taskDisconnected,
        taskIdleDisconnected,
        taskStalled,
        taskFreshRunning,
        taskCompleted,
        taskArchived,
      ],
      workspaces,
      transcripts: {
        "t-stalled": stalledTranscript,
        "t-completed": completedTranscript,
      },
      prefs: DEFAULT_ATTENTION_PREFS,
      nowMs: NOW,
    });

    expect(
      aggregation.activeItems.map((item) => `${item.kind}:${item.taskId}`),
    ).toEqual([
      "approval:t-approval",
      "question:t-question",
      "failed:t-failed",
      "failed:t-disc-unread",
      "stalled:t-stalled",
      "completed:t-completed",
    ]);

    expect(aggregation.counts).toEqual({
      all: 6,
      action: 2,
      problem: 3,
      completed: 1,
      muted: 0,
      snoozed: 0,
      approval: 1,
      question: 1,
      failed: 2,
      stalled: 1,
      blocking: 4,
      interactiveBlocking: 2,
    });

    const stalledItem = aggregation.activeItems.find(
      (i) => i.taskId === "t-stalled",
    );
    expect(stalledItem?.lastActivityText).toBe(
      "Running vitest src/list.test.ts",
    );
    expect(stalledItem?.waitingMs).toBe(DEFAULT_STALL_THRESHOLD_MS + 30_000);
    expect(stalledItem?.workspaceName).toBe("Braid");

    const completedItem = aggregation.activeItems.find(
      (i) => i.taskId === "t-completed",
    );
    expect(completedItem?.diffFiles).toBe(3);
    expect(completedItem?.planDone).toBe(2);
    expect(completedItem?.planTotal).toBe(3);

    expect(
      filterInboxItems(aggregation, "action").map((i) => i.taskId),
    ).toEqual(["t-approval", "t-question"]);
    expect(
      filterInboxItems(aggregation, "problem").map((i) => i.taskId),
    ).toEqual(["t-failed", "t-disc-unread", "t-stalled"]);
    expect(
      filterInboxItems(aggregation, "completed").map((i) => i.taskId),
    ).toEqual(["t-completed"]);
  });

  test("uses newer transcript event timestamp when evaluating local stall detection", () => {
    const task = makeTask({
      id: "t-running",
      status: "running",
      updatedAt: NOW - 10 * 60 * 1000, // 10 min ago on task record
    });
    const transcript = createTranscriptState("t-running");
    transcript.items.push({
      id: "tool-1",
      kind: "tool",
      itemId: "tool-1",
      toolKind: "execute",
      title: "pnpm test",
      input: null,
      locations: [],
      status: "inProgress",
      output: null,
      seq: 4,
      ts: NOW - 2 * 60 * 1000, // Only 2 min ago in live transcript
      turnId: "turn-1",
    });

    const notStalled = buildInboxItems({
      approvals: [],
      questions: [],
      tasks: [task],
      workspaces,
      transcripts: { "t-running": transcript },
      prefs: DEFAULT_ATTENTION_PREFS,
      nowMs: NOW,
    });
    expect(notStalled.activeItems).toHaveLength(0);

    // Lowering local threshold to 1 min flags it as stalled without any network call.
    const stalled = buildInboxItems({
      approvals: [],
      questions: [],
      tasks: [task],
      workspaces,
      transcripts: { "t-running": transcript },
      prefs: { ...DEFAULT_ATTENTION_PREFS, stallThresholdMs: 60_000 },
      nowMs: NOW,
    });
    expect(stalled.activeItems).toHaveLength(1);
    expect(stalled.activeItems[0]?.kind).toBe("stalled");
    expect(stalled.activeItems[0]?.waitingMs).toBe(2 * 60 * 1000);
    expect(stalled.activeItems[0]?.lastActivityText).toBe("pnpm test");
  });

  test("filters muted tasks/workspaces, snoozed items with auto-reappearance, and dismissed cursors", () => {
    const taskA = makeTask({
      id: "t-a",
      workspaceId: "ws-braid",
      status: "awaitingApproval",
      lastEventSeq: 5,
    });
    const taskB = makeTask({
      id: "t-b",
      workspaceId: "ws-api",
      status: "failed",
      unread: true,
      lastEventSeq: 4,
    });
    const taskC = makeTask({
      id: "t-c",
      workspaceId: "ws-braid",
      status: "failed",
      unread: false,
      lastEventSeq: 6,
    });

    const approvalId = approvalInboxItemId("t-a", "r-a");
    const prefs = {
      snoozedUntil: { [approvalId]: NOW + SNOOZE_15M_MS },
      mutedTaskIds: [],
      mutedWorkspaceIds: ["ws-api"],
      dismissedSeqByTask: { "t-c": 6 },
      stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    };

    const beforeExpiry = buildInboxItems({
      approvals: [makeApproval({ taskId: "t-a", requestId: "r-a" })],
      questions: [],
      tasks: [taskA, taskB, taskC],
      workspaces,
      transcripts: {},
      prefs,
      nowMs: NOW + 60_000,
    });

    expect(beforeExpiry.activeItems).toHaveLength(0);
    expect(beforeExpiry.snoozedItems.map((i) => i.id)).toEqual([approvalId]);
    expect(beforeExpiry.mutedItems.map((i) => i.taskId)).toEqual(["t-b"]);
    expect(beforeExpiry.mutedItems[0]?.mutedBy).toBe("workspace");
    expect(beforeExpiry.counts.blocking).toBe(0);
    expect(beforeExpiry.counts.interactiveBlocking).toBe(0);
    expect(beforeExpiry.counts.muted).toBe(1);
    expect(beforeExpiry.counts.snoozed).toBe(1);

    // Once snooze expires, approval reappears automatically in activeItems.
    const afterExpiry = buildInboxItems({
      approvals: [makeApproval({ taskId: "t-a", requestId: "r-a" })],
      questions: [],
      tasks: [taskA, taskB, { ...taskC, lastEventSeq: 7 }], // New seq re-alerts t-c too
      workspaces,
      transcripts: {},
      prefs,
      nowMs: NOW + SNOOZE_15M_MS,
    });

    expect(afterExpiry.activeItems.map((i) => i.taskId)).toEqual([
      "t-a",
      "t-c",
    ]);
    expect(afterExpiry.snoozedItems).toHaveLength(0);
    expect(afterExpiry.counts.blocking).toBe(2);
    expect(afterExpiry.counts.interactiveBlocking).toBe(1);
  });
});

describe("pickNextAttentionItem & jumpToNextAttentionTask", () => {
  test("cycles across unique unmuted unsnoozed tasks in priority order", () => {
    const items = buildInboxItems({
      approvals: [
        makeApproval({
          taskId: "t-1",
          requestId: "r-1",
          requestedAt: NOW - 200_000,
        }),
        makeApproval({
          taskId: "t-1",
          requestId: "r-2",
          requestedAt: NOW - 100_000,
        }),
      ],
      questions: [
        makeQuestion({
          taskId: "t-2",
          requestId: "q-1",
          requestedAt: NOW - 90_000,
        }),
      ],
      tasks: [
        makeTask({ id: "t-1", status: "awaitingApproval" }),
        makeTask({ id: "t-2", status: "running" }),
        makeTask({
          id: "t-3",
          status: "failed",
          unread: true,
          updatedAt: NOW - 50_000,
        }),
        makeTask({
          id: "t-4",
          status: "idle",
          unread: true,
          updatedAt: NOW - 10_000,
        }),
      ],
      workspaces,
      transcripts: {},
      prefs: DEFAULT_ATTENTION_PREFS,
      nowMs: NOW,
    }).activeItems;

    expect(pickNextAttentionItem([], null)).toBeNull();
    expect(pickNextAttentionItem(items, null)?.taskId).toBe("t-1");
    expect(pickNextAttentionItem(items, "t-other")?.taskId).toBe("t-1");
    expect(pickNextAttentionItem(items, "t-1")?.taskId).toBe("t-2");
    expect(pickNextAttentionItem(items, "t-2")?.taskId).toBe("t-3");
    expect(pickNextAttentionItem(items, "t-3")?.taskId).toBe("t-4");
    // Wraps around cleanly back to highest priority item.
    expect(pickNextAttentionItem(items, "t-4")?.taskId).toBe("t-1");
  });

  test("jumpToNextAttentionTask selects next priority task, skips muted/snoozed, and closes inbox", () => {
    useWorkspacesStore.setState({ workspaces });
    useTasksStore.setState({
      tasks: [
        makeTask({ id: "t-muted", status: "awaitingApproval" }),
        makeTask({
          id: "t-q",
          status: "running",
          updatedAt: NOW - 50_000,
        }),
        makeTask({
          id: "t-done",
          status: "idle",
          unread: true,
          updatedAt: NOW - 10_000,
        }),
      ],
      ready: true,
    });
    useApprovalsStore.setState({
      pending: [makeApproval({ taskId: "t-muted", requestId: "r-muted" })],
      inboxOpen: true,
      ready: true,
    });
    useQuestionsStore.setState({
      pending: [makeQuestion({ taskId: "t-q", requestId: "q-1" })],
      ready: true,
    });
    useAttentionPrefsStore.getState().muteTask("t-muted");

    const first = jumpToNextAttentionTask({ nowMs: NOW });
    expect(first?.taskId).toBe("t-q");
    expect(useUiStore.getState().selectedTaskId).toBe("t-q");
    expect(useApprovalsStore.getState().inboxOpen).toBe(false);

    const second = jumpToNextAttentionTask({ nowMs: NOW });
    expect(second?.taskId).toBe("t-done");
    expect(useUiStore.getState().selectedTaskId).toBe("t-done");

    // Verify stable ID helpers match generated IDs.
    expect(first?.id).toBe(questionInboxItemId("t-q", "q-1"));
    expect(second?.id).toBe(taskInboxItemId("completed", "t-done"));
  });
});
