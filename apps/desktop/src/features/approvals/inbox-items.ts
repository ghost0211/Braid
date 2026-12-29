import type {
  BotPendingAction,
  BotSummary,
  PendingApproval,
  PendingQuestion,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import { toast } from "../../components/ui";
import { t } from "../../i18n";
import { approvalKey, useApprovalsStore } from "../../stores/approvals";
import {
  type AttentionPrefs,
  getSnoozeUntil,
  isTaskDismissed,
  useAttentionPrefsStore,
} from "../../stores/attention-prefs";
import { useBotsStore } from "../../stores/bots";
import { questionKey, useQuestionsStore } from "../../stores/questions";
import { useTasksStore } from "../../stores/tasks";
import {
  type TranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  type BotPendingTaskLink,
  botPendingActionItemId,
  deduplicateBotPendingActions,
} from "../bot-shell/inbox-dedup";
import { openBotWorkspace } from "../bot-shell/navigation";

export type InboxItemKind =
  | "approval"
  | "question"
  | "botPlanConfirm"
  | "botReconcile"
  | "botReviewAccept"
  | "failed"
  | "stalled"
  | "completed";

export type InboxFilter = "all" | "action" | "problem" | "completed" | "muted";

export const INBOX_FILTER_ORDER: readonly InboxFilter[] = [
  "all",
  "action",
  "problem",
  "completed",
  "muted",
];

/** Priority ranking from most urgent (0) to normal (7). */
export const INBOX_KIND_PRIORITY: Readonly<Record<InboxItemKind, number>> = {
  approval: 0,
  question: 1,
  botPlanConfirm: 2,
  botReconcile: 3,
  botReviewAccept: 4,
  failed: 5,
  stalled: 6,
  completed: 7,
};

/** Returns whether an inbox item kind represents a Bot-unique action. */
export function isBotInboxKind(kind: InboxItemKind): boolean {
  return (
    kind === "botPlanConfirm" ||
    kind === "botReconcile" ||
    kind === "botReviewAccept"
  );
}

export interface UnifiedInboxItem {
  /** Stable unique identifier across all 5 categories. */
  id: string;
  kind: InboxItemKind;
  priority: number;
  taskId: string;
  taskTitle: string;
  provider: string;
  workspaceId: string | null;
  workspaceName: string | null;
  /** Primary display headline (may be empty for kinds whose headline is formatted in UI). */
  title: string;
  /** Recent tool call / activity summary (`lastActivityText`). */
  lastActivityText: string | null;
  diffFiles: number;
  diffAdditions: number;
  diffDeletions: number;
  planTotal: number;
  planDone: number;
  /** Epoch ms since when this item has been waiting or idle without progress. */
  waitingSince: number;
  /** Elapsed wait duration in ms (`Math.max(0, nowMs - waitingSince)`). */
  waitingMs: number;
  unread: boolean;
  disconnected: boolean;
  lastEventSeq: number;
  muted: boolean;
  mutedBy: "task" | "workspace" | null;
  snoozedUntil: number | null;
  approval?: PendingApproval;
  question?: PendingQuestion;
  task?: Task;
  botAction?: BotPendingAction;
  botName?: string;
  botRunGoal?: string;
  botLink?: BotPendingTaskLink;
}

export interface InboxBotCounts {
  planConfirm: number;
  reviewAccept: number;
  reconcile: number;
  total: number;
  deduplicated: number;
}

export interface InboxCounts {
  all: number;
  action: number;
  problem: number;
  completed: number;
  muted: number;
  snoozed: number;
  approval: number;
  question: number;
  failed: number;
  stalled: number;
  /** Strong blocking count: active (non-muted, non-snoozed) approval + question + Bot pending + failed. */
  blocking: number;
  /** Interactive actionable count: active approval + blocking question + Bot plan/reconcile/review. */
  interactiveBlocking: number;
}

export interface InboxAggregation {
  activeItems: UnifiedInboxItem[];
  snoozedItems: UnifiedInboxItem[];
  mutedItems: UnifiedInboxItem[];
  allItems: UnifiedInboxItem[];
  counts: InboxCounts;
  botCounts: InboxBotCounts;
}

export interface BuildInboxItemsInput {
  approvals: readonly PendingApproval[];
  questions: readonly PendingQuestion[];
  tasks: readonly Task[];
  workspaces: readonly Workspace[];
  transcripts: Readonly<Record<string, TranscriptState | undefined>>;
  prefs: AttentionPrefs;
  botSummaries?: readonly BotSummary[];
  nowMs?: number;
}

/** Builds stable inbox item IDs for each category. */
export function approvalInboxItemId(taskId: string, requestId: string): string {
  return `approval:${approvalKey(taskId, requestId)}`;
}

export function questionInboxItemId(taskId: string, requestId: string): string {
  return `question:${questionKey(taskId, requestId)}`;
}

export function taskInboxItemId(
  kind: "failed" | "stalled" | "completed",
  taskId: string,
): string {
  return `${kind}:${taskId}`;
}

function compactSummary(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= 140) return normalized;
  return `${normalized.slice(0, 137)}…`;
}

function resolveActivityText(
  task: Task | undefined,
  transcript: TranscriptState | undefined,
): string | null {
  const live = transcript?.lastActivityText.trim();
  if (live) return compactSummary(live);

  if (transcript && transcript.items.length > 0) {
    for (let i = transcript.items.length - 1; i >= 0; i -= 1) {
      const item = transcript.items[i];
      if (item.kind === "error" && item.message.trim()) {
        return compactSummary(item.message);
      }
      if (item.kind === "tool" && item.title.trim()) {
        return compactSummary(item.title);
      }
      if (item.kind === "agent" && item.text.trim()) {
        const lastLine =
          item.text
            .trim()
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .at(-1) ?? item.text;
        return compactSummary(lastLine);
      }
    }
  }

  const persisted = task?.lastActivity?.trim();
  if (persisted) return compactSummary(persisted);
  return null;
}

function resolveLastProgressAt(
  task: Task,
  transcript: TranscriptState | undefined,
): number {
  let latest = task.updatedAt;
  const lastItem = transcript?.items.at(-1);
  if (lastItem && Number.isFinite(lastItem.ts) && lastItem.ts > latest) {
    latest = lastItem.ts;
  }
  return latest;
}

function resolvePlanStats(transcript: TranscriptState | undefined): {
  planTotal: number;
  planDone: number;
} {
  const entries = transcript?.latestPlan;
  if (!entries || entries.length === 0) {
    return { planTotal: 0, planDone: 0 };
  }
  let done = 0;
  for (const entry of entries) {
    if (entry.status === "completed") done += 1;
  }
  return { planTotal: entries.length, planDone: done };
}

function resolveMuteInfo(
  prefs: Pick<AttentionPrefs, "mutedTaskIds" | "mutedWorkspaceIds">,
  taskId: string,
  workspaceId: string | null,
): { muted: boolean; mutedBy: "task" | "workspace" | null } {
  if (prefs.mutedTaskIds.includes(taskId)) {
    return { muted: true, mutedBy: "task" };
  }
  if (workspaceId && prefs.mutedWorkspaceIds.includes(workspaceId)) {
    return { muted: true, mutedBy: "workspace" };
  }
  return { muted: false, mutedBy: null };
}

function compareInboxItems(
  left: UnifiedInboxItem,
  right: UnifiedInboxItem,
): number {
  if (left.priority !== right.priority) {
    return left.priority - right.priority;
  }
  if (left.waitingSince !== right.waitingSince) {
    // Blocking waits and stalls put the longest-waiting item first;
    // failures and completions put the most recent event first.
    if (
      left.kind === "approval" ||
      left.kind === "question" ||
      left.kind === "botPlanConfirm" ||
      left.kind === "botReconcile" ||
      left.kind === "stalled"
    ) {
      return left.waitingSince - right.waitingSince;
    }
    return right.waitingSince - left.waitingSince;
  }
  return left.id.localeCompare(right.id);
}

/**
 * Aggregates existing attention categories (`approval`, `question`, `failed`,
 * `stalled`, `completed`) together with strictly deduplicated Bot-unique pending actions
 * (`botPlanConfirm`, `botReconcile`, `botReviewAccept`).
 */
export function buildInboxItems(input: BuildInboxItemsInput): InboxAggregation {
  const nowMs = input.nowMs ?? Date.now();
  const tasksById = new Map(input.tasks.map((task) => [task.id, task]));
  const workspacesById = new Map(
    input.workspaces.map((workspace) => [workspace.id, workspace]),
  );
  const blockedTaskIds = new Set<string>();
  const rawItems: UnifiedInboxItem[] = [];

  const botDedup = deduplicateBotPendingActions({
    botSummaries: input.botSummaries ?? [],
    approvals: input.approvals,
    questions: input.questions,
  });

  const workspaceMeta = (task: Task | undefined) => {
    if (!task || isScratchWorkspace(task.workspaceId)) {
      return { workspaceId: null, workspaceName: null };
    }
    return {
      workspaceId: task.workspaceId,
      workspaceName: workspacesById.get(task.workspaceId)?.name ?? null,
    };
  };

  // 1. Approvals (highest priority; Bot-managed approvals stay single rows annotated with botLink)
  for (const approval of input.approvals) {
    blockedTaskIds.add(approval.taskId);
    const task = tasksById.get(approval.taskId);
    const transcript = input.transcripts[approval.taskId];
    const { workspaceId, workspaceName } = workspaceMeta(task);
    const { muted, mutedBy } = resolveMuteInfo(
      input.prefs,
      approval.taskId,
      workspaceId,
    );
    const id = approvalInboxItemId(approval.taskId, approval.requestId);
    const activity = resolveActivityText(task, transcript);
    const { planTotal, planDone } = resolvePlanStats(transcript);
    const botLink = botDedup.approvalBotLinks.get(
      approvalKey(approval.taskId, approval.requestId),
    );

    rawItems.push({
      id,
      kind: "approval",
      priority: INBOX_KIND_PRIORITY.approval,
      taskId: approval.taskId,
      taskTitle: task?.title ?? approval.taskTitle,
      provider: task?.provider ?? approval.provider,
      workspaceId,
      workspaceName,
      title: approval.title,
      lastActivityText:
        activity && activity !== approval.title ? activity : null,
      diffFiles: task?.diffStats.files ?? 0,
      diffAdditions: task?.diffStats.additions ?? 0,
      diffDeletions: task?.diffStats.deletions ?? 0,
      planTotal,
      planDone,
      waitingSince: approval.requestedAt,
      waitingMs: Math.max(0, nowMs - approval.requestedAt),
      unread: task?.unread ?? false,
      disconnected: false,
      lastEventSeq: task?.lastEventSeq ?? 0,
      muted,
      mutedBy,
      snoozedUntil: getSnoozeUntil(input.prefs, id, approval.taskId, nowMs),
      approval,
      task,
      ...(botLink ? { botLink } : {}),
    });
  }

  // 2. Blocking questionnaires (Bot-managed questions stay single rows annotated with botLink)
  for (const question of input.questions) {
    if (question.mode !== "blockingRpc") continue;
    blockedTaskIds.add(question.taskId);
    const task = tasksById.get(question.taskId);
    const transcript = input.transcripts[question.taskId];
    const { workspaceId, workspaceName } = workspaceMeta(task);
    const { muted, mutedBy } = resolveMuteInfo(
      input.prefs,
      question.taskId,
      workspaceId,
    );
    const id = questionInboxItemId(question.taskId, question.requestId);
    const headline =
      question.title?.trim() || question.questions[0]?.prompt?.trim() || "";
    const activity = resolveActivityText(task, transcript);
    const { planTotal, planDone } = resolvePlanStats(transcript);
    const botLink = botDedup.questionBotLinks.get(
      questionKey(question.taskId, question.requestId),
    );

    rawItems.push({
      id,
      kind: "question",
      priority: INBOX_KIND_PRIORITY.question,
      taskId: question.taskId,
      taskTitle: task?.title ?? question.taskTitle,
      provider: task?.provider ?? question.provider,
      workspaceId,
      workspaceName,
      title: headline,
      lastActivityText: activity && activity !== headline ? activity : null,
      diffFiles: task?.diffStats.files ?? 0,
      diffAdditions: task?.diffStats.additions ?? 0,
      diffDeletions: task?.diffStats.deletions ?? 0,
      planTotal,
      planDone,
      waitingSince: question.requestedAt,
      waitingMs: Math.max(0, nowMs - question.requestedAt),
      unread: task?.unread ?? false,
      disconnected: false,
      lastEventSeq: task?.lastEventSeq ?? 0,
      muted,
      mutedBy,
      snoozedUntil: getSnoozeUntil(input.prefs, id, question.taskId, nowMs),
      question,
      task,
      ...(botLink ? { botLink } : {}),
    });
  }

  // 2.5. Deduplicated Bot-unique actions: planConfirm, reconcile, reviewAccept
  for (const { action, summary } of botDedup.botOnlyActions) {
    const kind: InboxItemKind =
      action.kind === "planConfirm"
        ? "botPlanConfirm"
        : action.kind === "reconcile"
          ? "botReconcile"
          : "botReviewAccept";
    const id = botPendingActionItemId(action);
    const workspaceId =
      summary.workspaceId && !isScratchWorkspace(summary.workspaceId)
        ? summary.workspaceId
        : null;
    const workspaceName =
      summary.workspaceName ??
      (workspaceId ? (workspacesById.get(workspaceId)?.name ?? null) : null);
    const muted = Boolean(
      workspaceId && input.prefs.mutedWorkspaceIds.includes(workspaceId),
    );
    const goalPreview = summary.currentRun?.goalPreview?.trim() ?? "";

    rawItems.push({
      id,
      kind,
      priority: INBOX_KIND_PRIORITY[kind],
      taskId: action.taskId ?? "",
      taskTitle: summary.name,
      provider: summary.coordinatorProvider,
      workspaceId,
      workspaceName,
      title: goalPreview,
      lastActivityText: null,
      diffFiles: 0,
      diffAdditions: 0,
      diffDeletions: 0,
      planTotal: summary.currentRun?.stepCount ?? 0,
      planDone: summary.currentRun?.completedStepCount ?? 0,
      waitingSince: action.createdAt,
      waitingMs: Math.max(0, nowMs - action.createdAt),
      unread: false,
      disconnected: false,
      lastEventSeq: 0,
      muted,
      mutedBy: muted ? "workspace" : null,
      snoozedUntil: getSnoozeUntil(input.prefs, id, "", nowMs),
      botAction: action,
      botName: summary.name,
      botRunGoal: goalPreview,
    });
  }

  // 3-5. Task-derived attention states: failed/disconnected, stalled, completed unread
  for (const task of input.tasks) {
    if (task.archived) continue;
    const transcript = input.transcripts[task.id];
    const { workspaceId, workspaceName } = workspaceMeta(task);
    const { muted, mutedBy } = resolveMuteInfo(
      input.prefs,
      task.id,
      workspaceId,
    );
    const activity = resolveActivityText(task, transcript);
    const { planTotal, planDone } = resolvePlanStats(transcript);
    const dismissed = isTaskDismissed(input.prefs, task.id, task.lastEventSeq);
    const lastProgressAt = resolveLastProgressAt(task, transcript);

    // 3. Failed or abnormally disconnected (unread)
    const isFailed = task.status === "failed" && !dismissed;
    const isAbnormalDisconnect =
      task.status === "disconnected" && task.unread && !dismissed;
    if (isFailed || isAbnormalDisconnect) {
      const id = taskInboxItemId("failed", task.id);
      rawItems.push({
        id,
        kind: "failed",
        priority: INBOX_KIND_PRIORITY.failed,
        taskId: task.id,
        taskTitle: task.title,
        provider: task.provider,
        workspaceId,
        workspaceName,
        title: "",
        lastActivityText: activity,
        diffFiles: task.diffStats.files,
        diffAdditions: task.diffStats.additions,
        diffDeletions: task.diffStats.deletions,
        planTotal,
        planDone,
        waitingSince: lastProgressAt,
        waitingMs: Math.max(0, nowMs - lastProgressAt),
        unread: task.unread,
        disconnected: isAbnormalDisconnect,
        lastEventSeq: task.lastEventSeq,
        muted,
        mutedBy,
        snoozedUntil: getSnoozeUntil(input.prefs, id, task.id, nowMs),
        task,
      });
      continue;
    }

    // 4. Stalled running/starting task exceeding local threshold without new progress
    if (
      (task.status === "running" || task.status === "starting") &&
      !blockedTaskIds.has(task.id) &&
      !botDedup.suppressedCompletedTaskIds.has(task.id) &&
      !dismissed
    ) {
      const idleMs = nowMs - lastProgressAt;
      if (idleMs >= input.prefs.stallThresholdMs) {
        const id = taskInboxItemId("stalled", task.id);
        rawItems.push({
          id,
          kind: "stalled",
          priority: INBOX_KIND_PRIORITY.stalled,
          taskId: task.id,
          taskTitle: task.title,
          provider: task.provider,
          workspaceId,
          workspaceName,
          title: "",
          lastActivityText: activity,
          diffFiles: task.diffStats.files,
          diffAdditions: task.diffStats.additions,
          diffDeletions: task.diffStats.deletions,
          planTotal,
          planDone,
          waitingSince: lastProgressAt,
          waitingMs: Math.max(0, idleMs),
          unread: task.unread,
          disconnected: false,
          lastEventSeq: task.lastEventSeq,
          muted,
          mutedBy,
          snoozedUntil: getSnoozeUntil(input.prefs, id, task.id, nowMs),
          task,
        });
      }
      continue;
    }

    // 5. Completed task with unread flag awaiting review (suppressed if already covered by Bot review/plan action)
    if (
      task.status === "idle" &&
      task.unread &&
      !blockedTaskIds.has(task.id) &&
      !botDedup.suppressedCompletedTaskIds.has(task.id) &&
      !dismissed
    ) {
      const id = taskInboxItemId("completed", task.id);
      rawItems.push({
        id,
        kind: "completed",
        priority: INBOX_KIND_PRIORITY.completed,
        taskId: task.id,
        taskTitle: task.title,
        provider: task.provider,
        workspaceId,
        workspaceName,
        title: "",
        lastActivityText: activity,
        diffFiles: task.diffStats.files,
        diffAdditions: task.diffStats.additions,
        diffDeletions: task.diffStats.deletions,
        planTotal,
        planDone,
        waitingSince: lastProgressAt,
        waitingMs: Math.max(0, nowMs - lastProgressAt),
        unread: task.unread,
        disconnected: false,
        lastEventSeq: task.lastEventSeq,
        muted,
        mutedBy,
        snoozedUntil: getSnoozeUntil(input.prefs, id, task.id, nowMs),
        task,
      });
    }
  }

  const activeItems: UnifiedInboxItem[] = [];
  const snoozedItems: UnifiedInboxItem[] = [];
  const mutedItems: UnifiedInboxItem[] = [];

  for (const item of rawItems) {
    if (item.muted) {
      mutedItems.push(item);
    } else if (item.snoozedUntil !== null) {
      snoozedItems.push(item);
    } else {
      activeItems.push(item);
    }
  }

  activeItems.sort(compareInboxItems);
  mutedItems.sort(compareInboxItems);
  snoozedItems.sort((left, right) => {
    const leftUntil = left.snoozedUntil ?? Number.POSITIVE_INFINITY;
    const rightUntil = right.snoozedUntil ?? Number.POSITIVE_INFINITY;
    if (leftUntil !== rightUntil) return leftUntil - rightUntil;
    return compareInboxItems(left, right);
  });

  let approval = 0;
  let question = 0;
  let botPlanConfirm = 0;
  let botReconcile = 0;
  let botReviewAccept = 0;
  let failed = 0;
  let stalled = 0;
  let completed = 0;
  for (const item of activeItems) {
    switch (item.kind) {
      case "approval":
        approval += 1;
        break;
      case "question":
        question += 1;
        break;
      case "botPlanConfirm":
        botPlanConfirm += 1;
        break;
      case "botReconcile":
        botReconcile += 1;
        break;
      case "botReviewAccept":
        botReviewAccept += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "stalled":
        stalled += 1;
        break;
      case "completed":
        completed += 1;
        break;
    }
  }

  const botTotal = botPlanConfirm + botReconcile + botReviewAccept;
  const counts: InboxCounts = {
    all: activeItems.length,
    action: approval + question + botTotal,
    problem: failed + stalled,
    completed,
    muted: mutedItems.length,
    snoozed: snoozedItems.length,
    approval,
    question,
    failed,
    stalled,
    blocking: approval + question + botTotal + failed,
    interactiveBlocking: approval + question + botTotal,
  };

  return {
    activeItems,
    snoozedItems,
    mutedItems,
    allItems: [...activeItems, ...snoozedItems, ...mutedItems],
    counts,
    botCounts: {
      planConfirm: botPlanConfirm,
      reviewAccept: botReviewAccept,
      reconcile: botReconcile,
      total: botTotal,
      deduplicated: botDedup.deduplicatedCount,
    },
  };
}

/** Filters an `InboxAggregation` for one of the 5 category pills. */
export function filterInboxItems(
  aggregation: InboxAggregation,
  filter: InboxFilter,
): UnifiedInboxItem[] {
  switch (filter) {
    case "all":
      return aggregation.activeItems;
    case "action":
      return aggregation.activeItems.filter(
        (item) =>
          item.kind === "approval" ||
          item.kind === "question" ||
          isBotInboxKind(item.kind),
      );
    case "problem":
      return aggregation.activeItems.filter(
        (item) => item.kind === "failed" || item.kind === "stalled",
      );
    case "completed":
      return aggregation.activeItems.filter(
        (item) => item.kind === "completed",
      );
    case "muted":
      return aggregation.mutedItems;
  }
}

function attentionTargetKey(item: UnifiedInboxItem): string {
  if (item.botAction) {
    return `bot:${item.botAction.botId}:${item.botAction.runId}`;
  }
  return item.taskId;
}

/**
 * Picks the next unique unmuted, unsnoozed attention item in priority order
 * (`approval -> question -> botPlanConfirm -> botReconcile -> botReviewAccept -> failed -> stalled -> completed`),
 * cycling cleanly when the user is already viewing one of the attention tasks or Bot runs.
 */
export function pickNextAttentionItem(
  activeItems: readonly UnifiedInboxItem[],
  currentTargetKey: string | null,
): UnifiedInboxItem | null {
  const uniqueByTarget: UnifiedInboxItem[] = [];
  const seen = new Set<string>();
  for (const item of activeItems) {
    const key = attentionTargetKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniqueByTarget.push(item);
  }
  if (uniqueByTarget.length === 0) return null;
  if (!currentTargetKey) return uniqueByTarget[0];
  const currentIndex = uniqueByTarget.findIndex(
    (item) => attentionTargetKey(item) === currentTargetKey,
  );
  if (currentIndex < 0) return uniqueByTarget[0];
  return uniqueByTarget[(currentIndex + 1) % uniqueByTarget.length];
}

/** Selects the next highest-priority task or Bot Run needing attention from live stores. */
export function jumpToNextAttentionTask(options?: {
  nowMs?: number;
  closeInbox?: boolean;
}): UnifiedInboxItem | null {
  const prefsState = useAttentionPrefsStore.getState();
  const aggregation = buildInboxItems({
    approvals: useApprovalsStore.getState().pending,
    questions: useQuestionsStore.getState().pending,
    tasks: useTasksStore.getState().tasks,
    workspaces: useWorkspacesStore.getState().workspaces,
    transcripts: useTranscriptStore.getState().tasks,
    botSummaries: useBotsStore.getState().summaries,
    prefs: {
      snoozedUntil: prefsState.snoozedUntil,
      mutedTaskIds: prefsState.mutedTaskIds,
      mutedWorkspaceIds: prefsState.mutedWorkspaceIds,
      dismissedSeqByTask: prefsState.dismissedSeqByTask,
      stallThresholdMs: prefsState.stallThresholdMs,
    },
    nowMs: options?.nowMs,
  });

  const ui = useUiStore.getState();
  const currentTargetKey =
    ui.view === "main"
      ? ui.selectedTaskId
      : ui.view === "bots" && ui.selectedBotId && ui.selectedBotRunId
        ? `bot:${ui.selectedBotId}:${ui.selectedBotRunId}`
        : null;
  const next = pickNextAttentionItem(aggregation.activeItems, currentTargetKey);
  if (!next) {
    toast(t("attention.jump.empty"), "info");
    return null;
  }

  if (next.botAction) {
    openBotWorkspace(next.botAction.botId, next.botAction.runId, "chat");
  } else {
    ui.selectTask(next.taskId);
  }
  if (options?.closeInbox !== false) {
    useApprovalsStore.getState().setInboxOpen(false);
  }
  return next;
}
