import type {
  BotSummary,
  PendingApproval,
  PendingQuestion,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import { describe, expect, test } from "vitest";
import { DEFAULT_ATTENTION_PREFS } from "../../stores/attention-prefs";
import {
  buildInboxItems,
  filterInboxItems,
  pickNextAttentionItem,
} from "../approvals/inbox-items";
import {
  botPendingActionItemId,
  deduplicateBotPendingActions,
  findBotContextForTask,
} from "./inbox-dedup";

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
    createdAt: NOW - 1_000_000,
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
    createdAt: NOW - 500_000,
    updatedAt: NOW - 50_000,
    lastEventSeq: 4,
    ...overrides,
  };
}

function makeBotSummary(
  overrides: Partial<BotSummary> & { id: string; name: string },
): BotSummary {
  return {
    revision: 1,
    avatar: "clipboardCheck",
    purpose: "Check handoffs",
    workspaceId: "ws-braid",
    workspaceName: "Braid",
    workspaceMissing: false,
    coordinatorProvider: "agy",
    workerCount: 2,
    enabled: true,
    archived: false,
    memoryRevision: "rev-0",
    pendingCount: 0,
    pendingActions: [],
    activeTaskIds: [],
    dailyUsage: {
      utcDay: "2026-12-29",
      resetsAt: NOW + 3_600_000,
      stepsUsed: 2,
      stepsLimit: 20,
      tokensUsed: 1200,
      tokenCompleteness: "complete",
    },
    createdAt: NOW - 100_000,
    updatedAt: NOW - 10_000,
    ...overrides,
  };
}

describe("deduplicateBotPendingActions & unified inbox integration", () => {
  test("strictly deduplicates Bot approval and question by (taskId, turnId, requestId) so each appears exactly once", () => {
    const approval: PendingApproval = {
      taskId: "task-bot-w1",
      taskTitle: "Worker 1 · 核对任务卡",
      provider: "codex",
      requestId: "req-bot-app-1",
      title: "Run command: git diff",
      detail: null,
      options: [
        { id: "allow", label: "Allow", kind: "allowOnce" },
        { id: "deny", label: "Deny", kind: "rejectOnce" },
      ],
      requestedAt: NOW - 60_000,
    };
    const question: PendingQuestion = {
      taskId: "task-bot-w2",
      taskTitle: "Worker 2 · 核对测试",
      provider: "agy",
      requestId: "req-bot-q-1",
      itemId: "item-q-1",
      title: "Confirm test scope",
      mode: "blockingRpc",
      questions: [
        {
          id: "scope",
          header: "Scope",
          prompt: "Include ignored tests?",
          options: [
            { id: "no", label: "No", description: null, recommended: true },
          ],
          allowOther: false,
          multiSelect: false,
          isSecret: false,
        },
      ],
      requestedAt: NOW - 50_000,
    };

    const botWithBrokerAndPlan = makeBotSummary({
      id: "bot-1",
      name: "交接检查员",
      pendingCount: 4,
      pendingActions: [
        // Exact broker collision (plus an accidental duplicate tuple!)
        {
          kind: "approval",
          botId: "bot-1",
          runId: "run-1",
          stepId: "step-1",
          taskId: "task-bot-w1",
          turnId: "turn-1",
          requestId: "req-bot-app-1",
          createdAt: NOW - 60_000,
        },
        {
          kind: "approval",
          botId: "bot-1",
          runId: "run-1",
          stepId: "step-1",
          taskId: "task-bot-w1",
          turnId: "turn-1",
          requestId: "req-bot-app-1",
          createdAt: NOW - 60_000,
        },
        {
          kind: "question",
          botId: "bot-1",
          runId: "run-1",
          stepId: "step-2",
          taskId: "task-bot-w2",
          turnId: "turn-2",
          requestId: "req-bot-q-1",
          createdAt: NOW - 50_000,
        },
        // Bot-unique plan confirmation
        {
          kind: "planConfirm",
          botId: "bot-1",
          runId: "run-2",
          createdAt: NOW - 40_000,
        },
      ],
      currentRun: {
        id: "run-2",
        botId: "bot-1",
        requestId: "r-req-2",
        revision: 2,
        mode: "plan",
        goalPreview: "检查 WP-152 交接文档",
        status: "awaitingPlan",
        stepCount: 1,
        completedStepCount: 1,
        pendingCount: 1,
        pendingKind: "planConfirm",
        taskIds: ["task-bot-coord-2"],
        activeTaskIds: [],
        verificationStatus: "unverified",
        createdAt: NOW - 45_000,
        updatedAt: NOW - 40_000,
      },
    });

    const botReviewAndReconcile = makeBotSummary({
      id: "bot-2",
      name: "回归审查员",
      pendingCount: 2,
      pendingActions: [
        {
          kind: "reviewAccept",
          botId: "bot-2",
          runId: "run-3",
          createdAt: NOW - 30_000,
        },
        {
          kind: "reconcile",
          botId: "bot-2",
          runId: "run-4",
          stepId: "step-r4",
          taskId: "task-bot-r4",
          createdAt: NOW - 20_000,
        },
      ],
      currentRun: {
        id: "run-3",
        botId: "bot-2",
        requestId: "r-req-3",
        revision: 4,
        mode: "plan",
        goalPreview: "回归核查变更列表",
        status: "review",
        stepCount: 2,
        completedStepCount: 2,
        pendingCount: 1,
        pendingKind: "reviewAccept",
        taskIds: ["task-bot-done-3"],
        activeTaskIds: [],
        verificationStatus: "unverified",
        createdAt: NOW - 35_000,
        updatedAt: NOW - 30_000,
      },
    });

    const archivedBot = makeBotSummary({
      id: "bot-archived",
      name: "已归档 Bot",
      archived: true,
      pendingCount: 1,
      pendingActions: [
        {
          kind: "planConfirm",
          botId: "bot-archived",
          runId: "run-arch",
          createdAt: NOW - 10_000,
        },
      ],
    });

    const dedup = deduplicateBotPendingActions({
      botSummaries: [botWithBrokerAndPlan, botReviewAndReconcile, archivedBot],
      approvals: [approval],
      questions: [question],
    });

    // Archived bot excluded; approval & question deduplicated; only 3 Bot-unique items emitted.
    expect(dedup.botOnlyActions.map((entry) => entry.action.kind)).toEqual([
      "planConfirm",
      "reviewAccept",
      "reconcile",
    ]);
    expect(dedup.approvalBotLinks.get("task-bot-w1:req-bot-app-1")).toEqual({
      botId: "bot-1",
      botName: "交接检查员",
      runId: "run-1",
      stepId: "step-1",
      taskId: "task-bot-w1",
      turnId: "turn-1",
      requestId: "req-bot-app-1",
    });
    expect(dedup.questionBotLinks.get("task-bot-w2:req-bot-q-1")?.botId).toBe(
      "bot-1",
    );
    expect(dedup.deduplicatedCount).toBe(3);
    expect(dedup.hasUnsyncedBrokerPending).toBe(false);
    expect(dedup.suppressedCompletedTaskIds.has("task-bot-done-3")).toBe(true);

    // Build full unified inbox including the Bot-managed completed unread task and an ordinary completed task.
    const aggregation = buildInboxItems({
      approvals: [approval],
      questions: [question],
      botSummaries: [botWithBrokerAndPlan, botReviewAndReconcile, archivedBot],
      tasks: [
        makeTask({
          id: "task-bot-w1",
          status: "awaitingApproval",
        }),
        makeTask({
          id: "task-bot-w2",
          status: "running",
        }),
        makeTask({
          id: "task-bot-done-3",
          status: "idle",
          unread: true, // Belongs to run-3 in review -> suppressed so no duplicate review card!
        }),
        makeTask({
          id: "task-ordinary-done",
          title: "普通任务已完成",
          status: "idle",
          unread: true,
        }),
      ],
      workspaces,
      transcripts: {},
      prefs: DEFAULT_ATTENTION_PREFS,
      nowMs: NOW,
    });

    expect(aggregation.activeItems.map((item) => item.kind)).toEqual([
      "approval",
      "question",
      "botPlanConfirm",
      "botReconcile",
      "botReviewAccept",
      "completed",
    ]);

    // Actionable items = 1 approval + 1 question + 1 planConfirm + 1 reconcile + 1 reviewAccept = 5.
    expect(aggregation.counts.action).toBe(5);
    expect(aggregation.counts.interactiveBlocking).toBe(5);
    expect(aggregation.counts.all).toBe(6);
    expect(filterInboxItems(aggregation, "action")).toHaveLength(5);
    expect(aggregation.botCounts).toEqual({
      planConfirm: 1,
      reviewAccept: 1,
      reconcile: 1,
      total: 3,
      deduplicated: 3,
    });

    // Linked Bot approval and question carry origin metadata without creating duplicate rows.
    const approvalItem = aggregation.activeItems.find(
      (i) => i.kind === "approval",
    );
    expect(approvalItem?.botLink?.botId).toBe("bot-1");
    expect(approvalItem?.botLink?.runId).toBe("run-1");

    // Next-attention cycling covers both Task items and Bot Run items cleanly.
    const first = pickNextAttentionItem(aggregation.activeItems, null);
    expect(first?.kind).toBe("approval");
    const afterQuestion = pickNextAttentionItem(
      aggregation.activeItems,
      "task-bot-w2",
    );
    expect(afterQuestion?.kind).toBe("botPlanConfirm");
    const afterPlan = pickNextAttentionItem(
      aggregation.activeItems,
      "bot:bot-1:run-2",
    );
    expect(afterPlan?.kind).toBe("botReconcile");
  });

  test("finds owning Bot context from summaries and loaded runs for task return banner", () => {
    const summary = makeBotSummary({
      id: "bot-ctx",
      name: "上下文检查员",
      activeTaskIds: ["task-live"],
      currentRun: {
        id: "run-ctx",
        botId: "bot-ctx",
        requestId: "req-ctx",
        revision: 1,
        mode: "plan",
        goalPreview: "检查上下文",
        status: "executing",
        stepCount: 2,
        completedStepCount: 0,
        pendingCount: 0,
        taskIds: ["task-coord", "task-live"],
        activeTaskIds: ["task-live"],
        verificationStatus: "unverified",
        createdAt: NOW - 10_000,
        updatedAt: NOW - 5_000,
      },
    });

    expect(findBotContextForTask("task-live", [summary])).toEqual({
      botId: "bot-ctx",
      botName: "上下文检查员",
      runId: "run-ctx",
      runGoalPreview: "检查上下文",
      taskId: "task-live",
      tab: "chat",
    });
    expect(findBotContextForTask("task-ordinary", [summary])).toBeNull();
    expect(
      botPendingActionItemId({
        kind: "planConfirm",
        botId: "bot-ctx",
        runId: "run-ctx",
      }),
    ).toBe("bot:planConfirm:bot-ctx:run-ctx");
  });
});
