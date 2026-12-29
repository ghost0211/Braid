import type { Task, TaskEventEnvelope, TaskId } from "@braid/protocol-ts";
import { api, type BraidApi } from "../../lib/ipc";
import { useApprovalsStore } from "../../stores/approvals";
import {
  BOT_ACTIVE_POLL_INTERVAL_MS,
  isBotRunActiveStatus,
  selectActiveBotTaskIds,
  selectHasActiveBotRuns,
  useBotsStore,
} from "../../stores/bots";
import { useQuestionsStore } from "../../stores/questions";
import { useUiStore } from "../../stores/ui";
import { deduplicateBotPendingActions } from "./inbox-dedup";

const DEFAULT_EVENT_COALESCE_MS = 80;
const DEFAULT_RESUME_COOLDOWN_MS = 300;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;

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
  consecutiveErrors: number;
  pollPausedOnErrors: boolean;
  refreshCount: number;
}

export interface BotShellSyncController {
  /** Starts subscriptions, initial summary fetch, and conditional active-run polling. */
  start: () => void;
  /** Manually requests a coalesced summary refresh (e.g. after user action or retry). */
  triggerRefresh: () => void;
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
  const now = options.now ?? (() => Date.now());

  let started = false;
  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveErrors = 0;
  let pollPausedOnErrors = false;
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

    try {
      await useBotsStore.getState().refreshSummaries();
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
      const ui = useUiStore.getState();
      await useBotsStore.getState().syncActiveAndStaleRunDetails({
        selectedBotId: ui.selectedBotId,
        selectedRunId: ui.selectedBotRunId,
      });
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
      if (!disposed) {
        syncPollSchedule();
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
      return;
    }
    const currentNow = now();
    if (currentNow - lastResumeAt < resumeCooldownMs) {
      syncPollSchedule();
      return;
    }
    lastResumeAt = currentNow;
    consecutiveErrors = 0;
    pollPausedOnErrors = false;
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
        syncPollSchedule();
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
    }
  }

  function triggerRefresh() {
    if (disposed) return;
    consecutiveErrors = 0;
    pollPausedOnErrors = false;
    void runSummaryRefresh("manual");
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearPollTimer();
    clearCoalesceTimer();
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
      consecutiveErrors,
      pollPausedOnErrors,
      refreshCount,
    };
  }

  return {
    start,
    triggerRefresh,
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
