import type { PendingQuestion } from "@braid/protocol-ts";
import { useEffect, useMemo, useState } from "react";
import { registerNextAttentionCommand } from "../../app/commands";
import { useApprovalsStore } from "../../stores/approvals";
import {
  getNextSnoozeExpiry,
  isItemSnoozed,
  isTaskMuted,
  useAttentionPrefsStore,
} from "../../stores/attention-prefs";
import { useBotsStore } from "../../stores/bots";
import { useQuestionsStore } from "../../stores/questions";
import { useTasksStore } from "../../stores/tasks";
import { useTranscriptStore } from "../../stores/transcript";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  botPendingActionItemId,
  deduplicateBotPendingActions,
} from "../bot-shell/inbox-dedup";
import {
  approvalInboxItemId,
  buildInboxItems,
  type InboxAggregation,
  questionInboxItemId,
} from "./inbox-items";

/** Counts blocking interactive questionnaires that require user response in the inbox. */
export function countBlockingQuestions(
  items: readonly Pick<PendingQuestion, "mode">[],
): number {
  let count = 0;
  for (const item of items) {
    if (item.mode === "blockingRpc") count += 1;
  }
  return count;
}

/** Schedules a single local wake-up timer only while an active snooze exists. */
function useSnoozeWakeupTick(
  snoozedUntil: Readonly<Record<string, number>>,
): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const now = Math.max(nowMs, Date.now());
    const nextExpiry = getNextSnoozeExpiry(snoozedUntil, now);
    if (nextExpiry === null) return;
    const delay = Math.min(Math.max(50, nextExpiry - now + 25), 60_000);
    const timer = window.setTimeout(() => {
      const current = Date.now();
      setNowMs(current);
      useAttentionPrefsStore.getState().pruneExpired(current);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [snoozedUntil, nowMs]);

  return nowMs;
}

function useRegisterNextAttentionCommand(): void {
  useEffect(() => registerNextAttentionCommand(), []);
}

/**
 * Reactive total badge count combining unmuted, unsnoozed pending approvals,
 * pending blocking questionnaires, and deduplicated Bot-only pending actions
 * (`planConfirm`, `reviewAccept`, `reconcile`). Strictly guarantees badge counts
 * match the expanded unified inbox actionable item list with zero duplicates.
 */
export function usePendingInboxCount(): number {
  useRegisterNextAttentionCommand();
  const approvals = useApprovalsStore((state) => state.pending);
  const questions = useQuestionsStore((state) => state.pending);
  const botSummaries = useBotsStore((state) => state.summaries);
  const tasks = useTasksStore((state) => state.tasks);
  const snoozedUntil = useAttentionPrefsStore((state) => state.snoozedUntil);
  const mutedTaskIds = useAttentionPrefsStore((state) => state.mutedTaskIds);
  const mutedWorkspaceIds = useAttentionPrefsStore(
    (state) => state.mutedWorkspaceIds,
  );
  const tickNow = useSnoozeWakeupTick(snoozedUntil);

  return useMemo(() => {
    const nowMs = Math.max(tickNow, Date.now());
    const prefs = { snoozedUntil, mutedTaskIds, mutedWorkspaceIds };
    const workspaceByTaskId = new Map<string, string | null>();
    for (const task of tasks) {
      workspaceByTaskId.set(
        task.id,
        isScratchWorkspace(task.workspaceId) ? null : task.workspaceId,
      );
    }

    let count = 0;
    for (const item of approvals) {
      const wsId = workspaceByTaskId.get(item.taskId) ?? null;
      const itemId = approvalInboxItemId(item.taskId, item.requestId);
      if (isTaskMuted(prefs, item.taskId, wsId)) continue;
      if (isItemSnoozed(prefs, itemId, item.taskId, nowMs)) continue;
      count += 1;
    }
    for (const item of questions) {
      if (item.mode !== "blockingRpc") continue;
      const wsId = workspaceByTaskId.get(item.taskId) ?? null;
      const itemId = questionInboxItemId(item.taskId, item.requestId);
      if (isTaskMuted(prefs, item.taskId, wsId)) continue;
      if (isItemSnoozed(prefs, itemId, item.taskId, nowMs)) continue;
      count += 1;
    }

    const { botOnlyActions } = deduplicateBotPendingActions({
      botSummaries,
      approvals,
      questions,
    });
    for (const { action, summary } of botOnlyActions) {
      const wsId =
        summary.workspaceId && !isScratchWorkspace(summary.workspaceId)
          ? summary.workspaceId
          : null;
      if (wsId && mutedWorkspaceIds.includes(wsId)) continue;
      const itemId = botPendingActionItemId(action);
      if (isItemSnoozed(prefs, itemId, "", nowMs)) continue;
      count += 1;
    }

    return count;
  }, [
    approvals,
    questions,
    botSummaries,
    tasks,
    snoozedUntil,
    mutedTaskIds,
    mutedWorkspaceIds,
    tickNow,
  ]);
}

/** Reactive unified inbox aggregation across existing attention categories and Bot pending actions. */
export function useAttentionInbox(
  nowMsOverride?: number,
  refreshKey = 0,
): InboxAggregation {
  useRegisterNextAttentionCommand();
  const approvals = useApprovalsStore((state) => state.pending);
  const questions = useQuestionsStore((state) => state.pending);
  const botSummaries = useBotsStore((state) => state.summaries);
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const transcripts = useTranscriptStore((state) => state.tasks);
  const snoozedUntil = useAttentionPrefsStore((state) => state.snoozedUntil);
  const mutedTaskIds = useAttentionPrefsStore((state) => state.mutedTaskIds);
  const mutedWorkspaceIds = useAttentionPrefsStore(
    (state) => state.mutedWorkspaceIds,
  );
  const dismissedSeqByTask = useAttentionPrefsStore(
    (state) => state.dismissedSeqByTask,
  );
  const stallThresholdMs = useAttentionPrefsStore(
    (state) => state.stallThresholdMs,
  );
  const tickNow = useSnoozeWakeupTick(snoozedUntil);

  return useMemo(() => {
    void refreshKey;
    return buildInboxItems({
      approvals,
      questions,
      botSummaries,
      tasks,
      workspaces,
      transcripts,
      prefs: {
        snoozedUntil,
        mutedTaskIds,
        mutedWorkspaceIds,
        dismissedSeqByTask,
        stallThresholdMs,
      },
      nowMs: nowMsOverride ?? Math.max(tickNow, Date.now()),
    });
  }, [
    approvals,
    questions,
    botSummaries,
    tasks,
    workspaces,
    transcripts,
    snoozedUntil,
    mutedTaskIds,
    mutedWorkspaceIds,
    dismissedSeqByTask,
    stallThresholdMs,
    tickNow,
    nowMsOverride,
    refreshKey,
  ]);
}

/** Reactive count of strong blocking items (unmuted, unsnoozed approvals + questions + failures). */
export function useBlockingAttentionCount(): number {
  return useAttentionInbox().counts.blocking;
}
