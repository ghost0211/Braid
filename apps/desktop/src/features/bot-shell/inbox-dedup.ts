import type {
  BotId,
  BotPendingAction,
  BotRun,
  BotRunId,
  BotSummary,
  PendingApproval,
  PendingQuestion,
  TaskId,
} from "@braid/protocol-ts";
import { approvalKey } from "../../stores/approvals";
import { questionKey } from "../../stores/questions";
import type { BotReturnContext } from "../../stores/ui";

/** Metadata correlating an existing global approval/question row to its owning Bot Run. */
export interface BotPendingTaskLink {
  botId: BotId;
  botName: string;
  runId: BotRunId;
  stepId: string | null;
  taskId: TaskId;
  turnId: string | null;
  requestId: string | null;
}

/** Bot-unique pending item ready to be surfaced in the unified inbox. */
export interface BotOnlyPendingEntry {
  action: BotPendingAction;
  summary: BotSummary;
}

/** Result of strict deduplication between Bot summary pendingActions and global approvals/questions. */
export interface DeduplicatedBotInboxData {
  /** Deduplicated Bot-unique pending actions (`planConfirm`, `reviewAccept`, `reconcile`). */
  botOnlyActions: BotOnlyPendingEntry[];
  /**
   * Maps `approvalKey(taskId, requestId)` -> Bot link metadata for approvals owned by a Bot step.
   * These approvals stay as single rows in the global approval inbox and are never duplicated.
   */
  approvalBotLinks: ReadonlyMap<string, BotPendingTaskLink>;
  /**
   * Maps `questionKey(taskId, requestId)` -> Bot link metadata for blocking questions owned by a Bot step.
   * These questions stay as single rows in the global question inbox and are never duplicated.
   */
  questionBotLinks: ReadonlyMap<string, BotPendingTaskLink>;
  /**
   * Managed task IDs belonging to a Bot run that already exposes a Bot-level pending action
   * (`planConfirm` / `reviewAccept` / `reconcile`), preventing duplicate "completed unread" noise.
   */
  suppressedCompletedTaskIds: ReadonlySet<string>;
  /** Count of Bot approval/question entries deduplicated against `(taskId, turnId, requestId)`. */
  deduplicatedCount: number;
  /** True when Bot summaries mention a waiting approval/question absent from broker stores. */
  hasUnsyncedBrokerPending: boolean;
}

/** Builds a stable unique inbox item ID for a Bot-only pending action. */
export function botPendingActionItemId(
  action: Pick<BotPendingAction, "kind" | "botId" | "runId" | "stepId">,
): string {
  return action.stepId
    ? `bot:${action.kind}:${action.botId}:${action.runId}:${action.stepId}`
    : `bot:${action.kind}:${action.botId}:${action.runId}`;
}

/** Canonical deduplication key across `(kind, taskId, turnId, requestId)` for broker-backed requests. */
export function brokerRequestDedupTuple(
  kind: "approval" | "question",
  taskId: string,
  turnId: string | null | undefined,
  requestId: string | null | undefined,
): string {
  return `${kind}:${taskId}:${turnId ?? ""}:${requestId ?? ""}`;
}

/**
 * Strictly deduplicates Bot summary pendingActions against existing global PendingApprovals
 * and blocking PendingQuestions using `(taskId, turnId, requestId)`.
 *
 * Guarantees:
 * - A Bot-managed task's approval or blocking questionnaire appears AT MOST ONCE in the inbox.
 * - Only Bot-unique actions (`planConfirm`, `reviewAccept`, `reconcile`) produce new inbox rows.
 * - Archived Bots are excluded.
 */
export function deduplicateBotPendingActions(input: {
  botSummaries: readonly BotSummary[];
  approvals: readonly PendingApproval[];
  questions: readonly PendingQuestion[];
}): DeduplicatedBotInboxData {
  const approvalKeys = new Set<string>();
  const approvalTaskIds = new Set<string>();
  for (const item of input.approvals) {
    approvalKeys.add(approvalKey(item.taskId, item.requestId));
    approvalTaskIds.add(item.taskId);
  }

  const questionKeys = new Set<string>();
  const questionTaskIds = new Set<string>();
  for (const item of input.questions) {
    if (item.mode !== "blockingRpc") continue;
    questionKeys.add(questionKey(item.taskId, item.requestId));
    questionTaskIds.add(item.taskId);
  }

  const seenBotOnlyKeys = new Set<string>();
  const seenBrokerTuples = new Set<string>();
  const seenBrokerReqKeys = new Set<string>();

  const botOnlyActions: BotOnlyPendingEntry[] = [];
  const approvalBotLinks = new Map<string, BotPendingTaskLink>();
  const questionBotLinks = new Map<string, BotPendingTaskLink>();
  const suppressedCompletedTaskIds = new Set<string>();
  let deduplicatedCount = 0;
  let hasUnsyncedBrokerPending = false;

  for (const summary of input.botSummaries) {
    if (summary.archived) continue;

    let hasBotLevelPending = false;

    for (const action of summary.pendingActions) {
      if (action.kind === "approval" || action.kind === "question") {
        const taskId = action.taskId ?? "";
        const turnId = action.turnId ?? null;
        const requestId = action.requestId ?? null;
        const tupleKey = brokerRequestDedupTuple(
          action.kind,
          taskId,
          turnId,
          requestId,
        );
        if (seenBrokerTuples.has(tupleKey)) {
          deduplicatedCount += 1;
          continue;
        }
        seenBrokerTuples.add(tupleKey);

        if (taskId && requestId) {
          const reqKey =
            action.kind === "approval"
              ? approvalKey(taskId, requestId)
              : questionKey(taskId, requestId);
          const scopedReqKey = `${action.kind}:${reqKey}`;
          if (seenBrokerReqKeys.has(scopedReqKey)) {
            deduplicatedCount += 1;
            continue;
          }
          seenBrokerReqKeys.add(scopedReqKey);

          const link: BotPendingTaskLink = {
            botId: action.botId,
            botName: summary.name,
            runId: action.runId,
            stepId: action.stepId ?? null,
            taskId,
            turnId,
            requestId,
          };

          if (action.kind === "approval") {
            if (approvalKeys.has(reqKey)) {
              approvalBotLinks.set(reqKey, link);
              deduplicatedCount += 1;
            } else {
              hasUnsyncedBrokerPending = true;
            }
          } else if (questionKeys.has(reqKey)) {
            questionBotLinks.set(reqKey, link);
            deduplicatedCount += 1;
          } else {
            hasUnsyncedBrokerPending = true;
          }
        } else if (taskId) {
          const existsInBroker =
            action.kind === "approval"
              ? approvalTaskIds.has(taskId)
              : questionTaskIds.has(taskId);
          if (existsInBroker) {
            deduplicatedCount += 1;
          } else {
            hasUnsyncedBrokerPending = true;
          }
        }
        continue;
      }

      // Bot-unique actions: planConfirm, reviewAccept, reconcile
      hasBotLevelPending = true;
      const itemKey = botPendingActionItemId(action);
      if (seenBotOnlyKeys.has(itemKey)) continue;
      seenBotOnlyKeys.add(itemKey);
      botOnlyActions.push({ action, summary });
    }

    if (hasBotLevelPending && summary.currentRun) {
      for (const taskId of summary.currentRun.taskIds) {
        suppressedCompletedTaskIds.add(taskId);
      }
      for (const taskId of summary.activeTaskIds) {
        suppressedCompletedTaskIds.add(taskId);
      }
    }
  }

  return {
    botOnlyActions,
    approvalBotLinks,
    questionBotLinks,
    suppressedCompletedTaskIds,
    deduplicatedCount,
    hasUnsyncedBrokerPending,
  };
}

/**
 * Resolves the owning Bot Run context for a given TaskId from cached summaries or loaded runs,
 * enabling a one-click return path even when the user opened the Task from the Unified Inbox.
 */
export function findBotContextForTask(
  taskId: TaskId | null | undefined,
  summaries: readonly BotSummary[],
  runsById?: Readonly<Record<BotRunId, BotRun | undefined>>,
): BotReturnContext | null {
  if (!taskId) return null;

  for (const summary of summaries) {
    const matchingAction = summary.pendingActions.find(
      (action) => action.taskId === taskId,
    );
    if (matchingAction) {
      return {
        botId: summary.id,
        botName: summary.name,
        runId: matchingAction.runId,
        runGoalPreview: summary.currentRun?.goalPreview,
        taskId,
        tab: "chat",
      };
    }

    if (
      summary.activeTaskIds.includes(taskId) ||
      summary.currentRun?.taskIds.includes(taskId)
    ) {
      if (summary.currentRun) {
        return {
          botId: summary.id,
          botName: summary.name,
          runId: summary.currentRun.id,
          runGoalPreview: summary.currentRun.goalPreview,
          taskId,
          tab: "chat",
        };
      }
    }
  }

  if (runsById) {
    for (const run of Object.values(runsById)) {
      if (!run) continue;
      if (run.steps.some((step) => step.taskId === taskId)) {
        const summary = summaries.find((item) => item.id === run.botId);
        return {
          botId: run.botId,
          botName: summary?.name ?? run.botId,
          runId: run.id,
          runGoalPreview: run.goal.trim().slice(0, 80),
          taskId,
          tab: "chat",
        };
      }
    }
  }

  return null;
}
