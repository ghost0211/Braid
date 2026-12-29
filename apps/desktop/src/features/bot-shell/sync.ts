import type {
  BotRunId,
  Task,
  TaskEventEnvelope,
  TaskId,
} from "@braid/protocol-ts";
import { api, type BraidApi } from "../../lib/ipc";
import { useApprovalsStore } from "../../stores/approvals";
import {
  BOT_ACTIVE_POLL_INTERVAL_MS,
  isBotRunActiveStatus,
  selectActiveBotTaskIds,
  selectHasActiveBotRuns,
  selectStaleRunDetailIds,
  useBotsStore,
} from "../../stores/bots";
import { useQuestionsStore } from "../../stores/questions";
import { useUiStore } from "../../stores/ui";
import { deduplicateBotPendingActions } from "./inbox-dedup";

const DEFAULT_EVENT_COALESCE_MS = 80;
const DEFAULT_RESUME_COOLDOWN_MS = 300;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const DEFAULT_DETAIL_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_DETAIL_RETRIES = 5;

/**
 * Only substantive lifecycle / state-transition task events trigger a coalesced
 * Bot summary refresh. High-frequency streaming deltas (`messageDelta`,
 * `reasoningDelta`, `agentMessageDelta`, `thinkingDelta`, `toolOutputDelta`,
 * `rawChunk`, etc.) are ignored unless a `seq` gap is detected.
 */
const BOT_SYNC_MILESTONE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "turnStarted",
  "turnCompleted",
  "permissionRequested",
  "permissionResolved",
  "questionRequested",
  "questionResolved",
  "error",
  "notice",
  "taskStatusChanged",
]);

export interface BotShellSyncDebugState {
  disposed: boolean;
  hasPollTimer: boolean;
  hasCoalesceTimer: boolean;
  hasDetailRetryTimer: boolean;
  consecutiveErrors: number;
  pollPausedOnErrors: boolean;
  detailRetryAttempts: number;
  detailRetryExhausted: boolean;
  refreshCount: number;
}

export interface BotShellSyncController {
  /** Starts subscriptions, initial summary fetch, and conditional active-run polling. */
  start: () => void;
  /** Manually requests a coalesced summary refresh (e.g. after user action or retry). */
  triggerRefresh: () => void;
  /** Resets bounded stale-detail backoff counters and re-evaluates stale details. */
  resetDetailRetry: () => void;
  /** Releases 100% of timers, DOM listeners, store subscriptions, and IPC subscriptions. */
  dispose: () => void;
  /** Snapshot of internal scheduling state for diagnostics and unit tests. */
  getDebugState: () => BotShellSyncDebugState;
}

export interface BotShellSyncOptions {
  client?: Pick<BraidApi, "onTaskEvent" | "onTaskUpdated">;
  pollIntervalMs?: number;
  eventCoalesceMs?: number;
  resumeCooldownMs?: number;
  maxBackoffMs?: number;
  detailRetryBaseDelayMs?: number;
  maxDetailRetries?: number;
  now?: () => number;
  /** Skip initial loadSummaries/refreshSummaries on start (useful for focused unit tests). */
  skipInitialRefresh?: boolean;
}

function collectTrackedBotTaskIds(): Set<TaskId> {
  const state = useBotsStore.getState();
  const ids = new Set<TaskId>(selectActiveBotTaskIds(state));
  for (const summary of state.summaries) {
    if (summary.currentRun) {
      for (const taskId of summary.currentRun.taskIds) {
        ids.add(taskId);
      }
    }
    for (const action of summary.pendingActions) {
      if (action.taskId) ids.add(action.taskId);
    }
  }
  for (const run of Object.values(state.runsById)) {
    if (!run || !isBotRunActiveStatus(run.status)) continue;
    for (const step of run.steps) {
      if (step.taskId) ids.add(step.taskId);
    }
  }
  return ids;
}

function isDocumentHidden(): boolean {
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  );
}

/**
 * Creates a self-contained background Bot summary synchronizer.
 *
 * Guarantees:
 * - Strictly summary-only (`refreshSummaries()`, never `botMemoryGet`).
 * - Chained `setTimeout` at `BOT_ACTIVE_POLL_INTERVAL_MS` (3000ms) ONLY while active runs exist
 *   and the window is visible; pauses immediately when idle or hidden.
 * - Coalesces burst/duplicate task events and focus/visibility wake storms into single requests.
 * - Exponential backoff + error pause on `botList` failures without leaking timers or disrupting
 *   normal projects, scratch chats, or the existing approvals inbox.
 * - 100% timer & listener teardown on `dispose()`.
 */
export function createBotShellSyncController(
  options: BotShellSyncOptions = {},
): BotShellSyncController {
  const client = options.client ?? api;
  const pollIntervalMs = options.pollIntervalMs ?? BOT_ACTIVE_POLL_INTERVAL_MS;
  const eventCoalesceMs = options.eventCoalesceMs ?? DEFAULT_EVENT_COALESCE_MS;
  const resumeCooldownMs =
    options.resumeCooldownMs ?? DEFAULT_RESUME_COOLDOWN_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const detailRetryBaseDelayMs =
    options.detailRetryBaseDelayMs ?? DEFAULT_DETAIL_RETRY_BASE_DELAY_MS;
  const maxDetailRetries =
    options.maxDetailRetries ?? DEFAULT_MAX_DETAIL_RETRIES;
  const now = options.now ?? (() => Date.now());

  let started = false;
  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let detailRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveErrors = 0;
  let pollPausedOnErrors = false;
  let detailRetryAttempts = 0;
  let detailRetryExhausted = false;
  let lastStaleSignature = "";
  let reconciledSummaryForSignature = false;
  let inSummaryRefresh = false;
  let inDetailRetry = false;
  let lastResumeAt = Number.NEGATIVE_INFINITY;
  let refreshCount = 0;
  let inflightBrokerSync = false;

  const lastSeqByTask = new Map<TaskId, number>();
  const lastTaskStatusByTask = new Map<TaskId, Task["status"]>();
  const cleanups: Array<() => void> = [];

  function clearPollTimer() {
    if (pollTimer !== null) {
      globalThis.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function clearCoalesceTimer() {
    if (coalesceTimer !== null) {
      globalThis.clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
  }

  function clearDetailRetryTimer() {
    if (detailRetryTimer !== null) {
      globalThis.clearTimeout(detailRetryTimer);
      detailRetryTimer = null;
    }
  }

  function getDetailSyncContext() {
    const ui = useUiStore.getState();
    return {
      selectedBotId: ui.selectedBotId,
      selectedRunId: ui.selectedBotRunId,
    };
  }

  function getStaleSnapshot(): {
    staleIds: BotRunId[];
    signature: string;
  } {
    const state = useBotsStore.getState();
    const context = getDetailSyncContext();
    const staleIds = selectStaleRunDetailIds(state, context);
    if (staleIds.length === 0) {
      return { staleIds, signature: "" };
    }
    const summarySigByRunId = new Map<BotRunId, string>();
    for (const summary of state.summaries) {
      const cur = summary.currentRun;
      if (cur) {
        summarySigByRunId.set(
          cur.id,
          `${cur.revision}:${cur.status}:${cur.updatedAt}:${cur.completedStepCount}/${cur.stepCount}:${cur.pendingCount}`,
        );
      }
    }
    const signature = [...staleIds]
      .sort()
      .map((id) => `${id}@${summarySigByRunId.get(id) ?? "exited"}`)
      .join("|");
    return { staleIds, signature };
  }

  function resetDetailRetryState(clearSignature: boolean) {
    clearDetailRetryTimer();
    detailRetryAttempts = 0;
    detailRetryExhausted = false;
    reconciledSummaryForSignature = false;
    if (clearSignature) {
      lastStaleSignature = "";
    }
    useBotsStore.getState().setStaleDetailRetryExhausted([]);
  }

  function computeDetailRetryDelay(): number {
    const factor = 2 ** Math.min(detailRetryAttempts, 10);
    return detailRetryBaseDelayMs * factor;
  }

  function syncDetailRetrySchedule() {
    if (disposed) {
      clearDetailRetryTimer();
      return;
    }
    if (inSummaryRefresh || inDetailRetry) {
      return;
    }
    const { staleIds, signature } = getStaleSnapshot();
    if (staleIds.length === 0) {
      if (
        detailRetryTimer !== null ||
        detailRetryAttempts !== 0 ||
        detailRetryExhausted ||
        lastStaleSignature !== ""
      ) {
        resetDetailRetryState(true);
      }
      return;
    }
    if (signature !== lastStaleSignature) {
      lastStaleSignature = signature;
      detailRetryAttempts = 0;
      detailRetryExhausted = false;
      reconciledSummaryForSignature = false;
      clearDetailRetryTimer();
      useBotsStore.getState().setStaleDetailRetryExhausted([]);
    }
    if (isDocumentHidden() || detailRetryExhausted) {
      clearDetailRetryTimer();
      return;
    }
    const botState = useBotsStore.getState();
    if (staleIds.every((id) => Boolean(botState.runLoadingById[id]))) {
      return;
    }
    if (detailRetryTimer !== null) {
      return;
    }
    const delay = computeDetailRetryDelay();
    detailRetryTimer = globalThis.setTimeout(() => {
      detailRetryTimer = null;
      if (disposed) return;
      void runDetailRetry();
    }, delay);
  }

  async function runDetailRetry(): Promise<void> {
    if (disposed || inDetailRetry) return;
    if (isDocumentHidden()) {
      clearDetailRetryTimer();
      return;
    }

    const before = getStaleSnapshot();
    if (before.staleIds.length === 0) {
      resetDetailRetryState(true);
      return;
    }

    inDetailRetry = true;
    try {
      const context = getDetailSyncContext();
      await useBotsStore.getState().syncActiveAndStaleRunDetails(context);
      if (disposed) return;

      const after = getStaleSnapshot();
      if (after.staleIds.length === 0) {
        resetDetailRetryState(true);
        return;
      }

      if (after.signature !== lastStaleSignature) {
        lastStaleSignature = after.signature;
        detailRetryAttempts = 0;
        detailRetryExhausted = false;
        reconciledSummaryForSignature = false;
        useBotsStore.getState().setStaleDetailRetryExhausted([]);
        return;
      }

      detailRetryAttempts += 1;

      // Only refresh full summaries if botRunGet succeeded without error yet detail
      // persistently disagrees with summary (at most once per stale signature).
      const botState = useBotsStore.getState();
      const allSucceededWithoutError = after.staleIds.every(
        (id) => botState.runErrorById[id] == null,
      );
      if (
        allSucceededWithoutError &&
        detailRetryAttempts >= 2 &&
        !reconciledSummaryForSignature
      ) {
        reconciledSummaryForSignature = true;
        try {
          await useBotsStore
            .getState()
            .refreshSummaries(undefined, { skipDetailSync: true });
        } catch {
          // Best-effort reconciliation; bounded retry limit still caps execution.
        }
        if (disposed) return;
        const afterSummary = getStaleSnapshot();
        if (afterSummary.staleIds.length === 0) {
          resetDetailRetryState(true);
          return;
        }
      }

      if (detailRetryAttempts >= maxDetailRetries) {
        detailRetryExhausted = true;
        clearDetailRetryTimer();
        useBotsStore.getState().setStaleDetailRetryExhausted(after.staleIds);
      }
    } finally {
      inDetailRetry = false;
      if (!disposed) {
        syncPollSchedule();
        syncDetailRetrySchedule();
      }
    }
  }

  function computePollDelay(): number {
    if (consecutiveErrors <= 0) return pollIntervalMs;
    const factor = 2 ** Math.min(consecutiveErrors, 4);
    return Math.min(pollIntervalMs * factor, maxBackoffMs);
  }

  function syncPollSchedule() {
    if (disposed) {
      clearPollTimer();
      return;
    }
    const hasActive = selectHasActiveBotRuns(useBotsStore.getState());
    if (!hasActive || isDocumentHidden() || pollPausedOnErrors) {
      clearPollTimer();
      return;
    }
    if (pollTimer !== null) {
      return;
    }
    const delay = computePollDelay();
    pollTimer = globalThis.setTimeout(() => {
      pollTimer = null;
      if (disposed) return;
      void runSummaryRefresh("poll");
    }, delay);
  }

  function reconcileBrokerIfNeeded() {
    if (disposed || inflightBrokerSync) return;
    const botState = useBotsStore.getState();
    const { hasUnsyncedBrokerPending } = deduplicateBotPendingActions({
      botSummaries: botState.summaries,
      approvals: useApprovalsStore.getState().pending,
      questions: useQuestionsStore.getState().pending,
    });
    if (!hasUnsyncedBrokerPending) return;
    inflightBrokerSync = true;
    void Promise.allSettled([
      useApprovalsStore.getState().load(),
      useQuestionsStore.getState().load(),
    ]).finally(() => {
      inflightBrokerSync = false;
    });
  }

  async function runSummaryRefresh(
    source: "initial" | "event" | "poll" | "resume" | "manual",
  ): Promise<void> {
    if (disposed) return;
    refreshCount += 1;
    inSummaryRefresh = true;

    try {
      await useBotsStore
        .getState()
        .refreshSummaries(undefined, { skipDetailSync: true });
      if (disposed) return;
      consecutiveErrors = 0;
      pollPausedOnErrors = false;

      const tracked = collectTrackedBotTaskIds();
      for (const taskId of lastSeqByTask.keys()) {
        if (!tracked.has(taskId)) {
          lastSeqByTask.delete(taskId);
        }
      }
      for (const taskId of lastTaskStatusByTask.keys()) {
        if (!tracked.has(taskId)) {
          lastTaskStatusByTask.delete(taskId);
        }
      }

      // Sync stale/active cached Run details and currently selected Bot's currentRun
      // regardless of whether `ui.selectedBotRunId` is set or which view is active.
      await useBotsStore
        .getState()
        .syncActiveAndStaleRunDetails(getDetailSyncContext());
      if (disposed) return;

      if (source !== "initial") {
        reconcileBrokerIfNeeded();
      }
    } catch {
      if (disposed) return;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        pollPausedOnErrors = true;
      }
    } finally {
      inSummaryRefresh = false;
      if (!disposed) {
        syncPollSchedule();
        syncDetailRetrySchedule();
      }
    }
  }

  function scheduleCoalescedRefresh(resetBackoff = false) {
    if (disposed) return;
    if (resetBackoff) {
      consecutiveErrors = 0;
      pollPausedOnErrors = false;
    }
    if (coalesceTimer !== null) return;
    coalesceTimer = globalThis.setTimeout(() => {
      coalesceTimer = null;
      if (disposed) return;
      void runSummaryRefresh("event");
    }, eventCoalesceMs);
  }

  function handleTaskEvent(envelope: TaskEventEnvelope) {
    if (disposed) return;
    const tracked = collectTrackedBotTaskIds();
    if (!tracked.has(envelope.taskId)) return;

    const prevSeq = lastSeqByTask.get(envelope.taskId);
    const hasLagGap = prevSeq !== undefined && envelope.seq > prevSeq + 1;
    if (prevSeq === undefined || envelope.seq > prevSeq) {
      lastSeqByTask.set(envelope.taskId, envelope.seq);
    }

    if (BOT_SYNC_MILESTONE_EVENT_TYPES.has(envelope.event.type) || hasLagGap) {
      scheduleCoalescedRefresh(false);
    }
  }

  function handleTaskUpdated(task: Task) {
    if (disposed) return;
    const tracked = collectTrackedBotTaskIds();
    if (!tracked.has(task.id)) return;
    const prevStatus = lastTaskStatusByTask.get(task.id);
    lastTaskStatusByTask.set(task.id, task.status);
    if (prevStatus !== undefined && prevStatus === task.status) {
      return;
    }
    scheduleCoalescedRefresh(false);
  }

  function handleResume() {
    if (disposed) return;
    if (isDocumentHidden()) {
      clearPollTimer();
      clearDetailRetryTimer();
      return;
    }
    const currentNow = now();
    if (currentNow - lastResumeAt < resumeCooldownMs) {
      syncPollSchedule();
      syncDetailRetrySchedule();
      return;
    }
    lastResumeAt = currentNow;
    consecutiveErrors = 0;
    pollPausedOnErrors = false;
    resetDetailRetryState(false);
    void runSummaryRefresh("resume");
  }

  function start() {
    if (started || disposed) return;
    started = true;

    cleanups.push(client.onTaskEvent(handleTaskEvent));
    cleanups.push(client.onTaskUpdated(handleTaskUpdated));

    cleanups.push(
      useBotsStore.subscribe((state, prevState) => {
        if (disposed) return;
        if (
          pollPausedOnErrors &&
          state.summaries !== prevState.summaries &&
          state.summariesError === null
        ) {
          consecutiveErrors = 0;
          pollPausedOnErrors = false;
        }
        if (state.manualDetailRefreshSeq !== prevState.manualDetailRefreshSeq) {
          clearDetailRetryTimer();
          detailRetryAttempts = 0;
          detailRetryExhausted = false;
          reconciledSummaryForSignature = false;
        }
        syncPollSchedule();
        syncDetailRetrySchedule();
      }),
    );

    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleResume);
      cleanups.push(() => window.removeEventListener("focus", handleResume));
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleResume);
      cleanups.push(() =>
        document.removeEventListener("visibilitychange", handleResume),
      );
    }

    if (!options.skipInitialRefresh) {
      void runSummaryRefresh("initial");
    } else {
      syncPollSchedule();
      syncDetailRetrySchedule();
    }
  }

  function triggerRefresh() {
    if (disposed) return;
    consecutiveErrors = 0;
    pollPausedOnErrors = false;
    resetDetailRetryState(false);
    void runSummaryRefresh("manual");
  }

  function resetDetailRetry() {
    if (disposed) return;
    resetDetailRetryState(false);
    syncDetailRetrySchedule();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearPollTimer();
    clearCoalesceTimer();
    clearDetailRetryTimer();
    lastSeqByTask.clear();
    lastTaskStatusByTask.clear();
    while (cleanups.length > 0) {
      const stop = cleanups.pop();
      stop?.();
    }
  }

  function getDebugState(): BotShellSyncDebugState {
    return {
      disposed,
      hasPollTimer: pollTimer !== null,
      hasCoalesceTimer: coalesceTimer !== null,
      hasDetailRetryTimer: detailRetryTimer !== null,
      consecutiveErrors,
      pollPausedOnErrors,
      detailRetryAttempts,
      detailRetryExhausted,
      refreshCount,
    };
  }

  return {
    start,
    triggerRefresh,
    resetDetailRetry,
    dispose,
    getDebugState,
  };
}

let singletonRefs = 0;
let singletonController: BotShellSyncController | null = null;

/** Ref-counted global connector for app shell / bootstrap; guarantees zero duplicate timers. */
export function connectBotShellSync(): () => void {
  singletonRefs += 1;
  if (singletonRefs === 1) {
    singletonController = createBotShellSyncController();
    singletonController.start();
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    singletonRefs = Math.max(0, singletonRefs - 1);
    if (singletonRefs === 0 && singletonController) {
      const controller = singletonController;
      singletonController = null;
      controller.dispose();
    }
  };
}

/** Triggers an immediate manual refresh on the active singleton sync controller (if connected). */
export function refreshBotShellSync(): void {
  if (singletonController) {
    singletonController.triggerRefresh();
  } else {
    void useBotsStore
      .getState()
      .refreshSummaries()
      .catch(() => undefined);
  }
}

/** Test-only helper to inspect or reset the ref-counted singleton sync controller. */
export function getBotShellSyncDebugState(): BotShellSyncDebugState | null {
  return singletonController?.getDebugState() ?? null;
}
