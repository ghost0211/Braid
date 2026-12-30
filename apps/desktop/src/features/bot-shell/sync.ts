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
  type StaleRunDetailContext,
  selectActiveBotTaskIds,
  selectHasActiveBotRuns,
  selectRetryableStaleRunDetailIds,
  selectRunSummaryFingerprint,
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
  exhaustedDetailRunIds: BotRunId[];
  detailRetryAttemptsByRun: Record<BotRunId, number>;
  refreshCount: number;
}

interface PerRunDetailRetryEntry {
  attempts: number;
  nextRetryAt: number;
  exhausted: boolean;
  fingerprint: string;
  reconciledSummary: boolean;
}

interface InflightDetailRun {
  token: number;
  fingerprint: string;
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
  let detailRetryTimerDueAt: number | null = null;
  let consecutiveErrors = 0;
  let pollPausedOnErrors = false;
  let detailRetryEpoch = 0;
  let detailFetchTokenSeq = 0;
  let lastResumeAt = Number.NEGATIVE_INFINITY;
  let refreshCount = 0;
  let inflightBrokerSync = false;

  const detailRetryByRun = new Map<BotRunId, PerRunDetailRetryEntry>();
  const attemptedDetailFpByRun = new Map<BotRunId, string>();
  const inflightDetailFetchRuns = new Map<BotRunId, InflightDetailRun>();
  const inflightDetailRetryRuns = new Map<BotRunId, InflightDetailRun>();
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
    detailRetryTimerDueAt = null;
  }

  function getDetailSyncContext() {
    const ui = useUiStore.getState();
    return {
      selectedBotId: ui.selectedBotId,
      selectedRunId: ui.selectedBotRunId,
    };
  }

  function getStaleRunFingerprints(): Map<BotRunId, string> {
    const state = useBotsStore.getState();
    const context = getDetailSyncContext();
    const staleIds = selectStaleRunDetailIds(state, context);
    const fingerprints = new Map<BotRunId, string>();
    for (const id of staleIds) {
      fingerprints.set(id, selectRunSummaryFingerprint(state, id));
    }
    return fingerprints;
  }

  function computeDetailRetryDelay(attempts: number): number {
    const factor = 2 ** Math.min(attempts, 10);
    return detailRetryBaseDelayMs * factor;
  }

  /**
   * Reconciles per-run backoff entries and in-flight version trackers against
   * current stale runs and fingerprints:
   * - Deletes retry entries for runs that are no longer stale.
   * - Deletes retry entries whose authoritative summary fingerprint changed so the
   *   run gets an immediate fresh attempt and fresh backoff budget.
   * - Invalidates stale-fingerprint in-flight retry tokens and fetch trackers so a
   *   hung older-version request never blocks a newer version or mutates its retry
   *   state when unblocking later.
   */
  function reconcilePerRunRetryEntries(): Map<BotRunId, string> {
    const staleFingerprints = getStaleRunFingerprints();
    const botState = useBotsStore.getState();
    const clearedExhaustedIds: BotRunId[] = [];

    for (const [runId, entry] of detailRetryByRun) {
      const currentFp = staleFingerprints.get(runId);
      if (currentFp === undefined || currentFp !== entry.fingerprint) {
        detailRetryByRun.delete(runId);
        if (entry.exhausted || botState.runDetailRetryExhaustedById[runId]) {
          clearedExhaustedIds.push(runId);
        }
      }
    }

    for (const [runId, inflight] of inflightDetailRetryRuns) {
      const currentFp = staleFingerprints.get(runId);
      if (currentFp === undefined || currentFp !== inflight.fingerprint) {
        inflightDetailRetryRuns.delete(runId);
      }
    }

    for (const [runId, inflight] of inflightDetailFetchRuns) {
      const currentFp = staleFingerprints.get(runId);
      if (currentFp !== undefined && currentFp !== inflight.fingerprint) {
        inflightDetailFetchRuns.delete(runId);
      }
    }

    for (const [runId, attemptedFp] of attemptedDetailFpByRun) {
      const currentFp = staleFingerprints.get(runId);
      if (currentFp === undefined || currentFp !== attemptedFp) {
        attemptedDetailFpByRun.delete(runId);
      }
    }

    if (clearedExhaustedIds.length > 0) {
      useBotsStore
        .getState()
        .setStaleDetailRetryExhausted(clearedExhaustedIds, false);
    }

    return staleFingerprints;
  }

  function isRunDetailInFlight(
    botState: ReturnType<typeof useBotsStore.getState>,
    runId: BotRunId,
    currentFp: string,
  ): boolean {
    const inflightFetch = inflightDetailFetchRuns.get(runId);
    if (inflightFetch?.fingerprint === currentFp) {
      return true;
    }
    const inflightRetry = inflightDetailRetryRuns.get(runId);
    if (inflightRetry?.fingerprint === currentFp) {
      return true;
    }
    if (!botState.runLoadingById[runId]) {
      return false;
    }
    const loadingFp = botState.runLoadingTargetFingerprintById[runId];
    if (loadingFp !== undefined) {
      return loadingFp === currentFp;
    }
    if (inflightFetch || inflightRetry) {
      return false;
    }
    return true;
  }

  function resetDetailRetryState() {
    detailRetryEpoch += 1;
    clearDetailRetryTimer();
    detailRetryByRun.clear();
    attemptedDetailFpByRun.clear();
    // Preserve inflightDetailFetchRuns and inflightDetailRetryRuns because those
    // requests are still genuinely in-flight on their recorded fingerprints:
    // keeping them maintains same-version deduplication while allowing newer
    // revisions/fingerprints to supersede hung requests cleanly.
    useBotsStore.getState().setStaleDetailRetryExhausted([]);
  }

  function launchBackgroundDetailFetch(
    runId: BotRunId,
    fingerprint: string,
    context: StaleRunDetailContext,
  ): void {
    const existingRetry = detailRetryByRun.get(runId);
    if (
      existingRetry &&
      existingRetry.fingerprint === fingerprint &&
      existingRetry.attempts === 0 &&
      !existingRetry.exhausted &&
      inflightDetailRetryRuns.get(runId)?.fingerprint !== fingerprint
    ) {
      detailRetryByRun.delete(runId);
    }
    attemptedDetailFpByRun.set(runId, fingerprint);
    const token = ++detailFetchTokenSeq;
    inflightDetailFetchRuns.set(runId, { token, fingerprint });

    void useBotsStore
      .getState()
      .syncActiveAndStaleRunDetails({
        ...context,
        runIds: [runId],
        skipExhausted: true,
      })
      .catch(() => undefined)
      .finally(() => {
        if (inflightDetailFetchRuns.get(runId)?.token === token) {
          inflightDetailFetchRuns.delete(runId);
        }
        if (!disposed) {
          syncPollSchedule();
          syncDetailRetrySchedule();
        }
      });
  }

  function syncDetailRetrySchedule() {
    if (disposed) {
      clearDetailRetryTimer();
      return;
    }

    const staleFingerprints = reconcilePerRunRetryEntries();
    if (staleFingerprints.size === 0) {
      clearDetailRetryTimer();
      return;
    }

    const botState = useBotsStore.getState();
    const currentNow = now();

    for (const [runId, fp] of staleFingerprints) {
      if (isRunDetailInFlight(botState, runId, fp)) {
        attemptedDetailFpByRun.set(runId, fp);
        const existing = detailRetryByRun.get(runId);
        if (
          existing &&
          existing.fingerprint === fp &&
          existing.attempts === 0 &&
          !existing.exhausted &&
          inflightDetailRetryRuns.get(runId)?.fingerprint !== fp
        ) {
          detailRetryByRun.delete(runId);
        }
        continue;
      }
      if (detailRetryByRun.has(runId)) continue;
      const recordedFp = botState.runDetailExhaustedFingerprintById[runId];
      const alreadyExhaustedInStore =
        Boolean(botState.runDetailRetryExhaustedById[runId]) &&
        (recordedFp === undefined || recordedFp === fp);

      detailRetryByRun.set(runId, {
        attempts: alreadyExhaustedInStore ? maxDetailRetries : 0,
        nextRetryAt: alreadyExhaustedInStore
          ? Number.POSITIVE_INFINITY
          : currentNow + computeDetailRetryDelay(0),
        exhausted: alreadyExhaustedInStore,
        fingerprint: fp,
        reconciledSummary: false,
      });
    }

    if (isDocumentHidden()) {
      clearDetailRetryTimer();
      return;
    }

    let earliestDue: number | null = null;
    for (const [runId, entry] of detailRetryByRun) {
      if (entry.exhausted) continue;
      if (isRunDetailInFlight(botState, runId, entry.fingerprint)) {
        continue;
      }
      if (earliestDue === null || entry.nextRetryAt < earliestDue) {
        earliestDue = entry.nextRetryAt;
      }
    }

    if (earliestDue === null) {
      clearDetailRetryTimer();
      return;
    }

    if (detailRetryTimer !== null && detailRetryTimerDueAt === earliestDue) {
      return;
    }

    clearDetailRetryTimer();
    detailRetryTimerDueAt = earliestDue;
    const delay = Math.max(0, earliestDue - currentNow);
    detailRetryTimer = globalThis.setTimeout(() => {
      detailRetryTimer = null;
      detailRetryTimerDueAt = null;
      if (disposed) return;
      runDetailRetry();
    }, delay);
  }

  async function runDetailRetryForRun(
    runId: BotRunId,
    entryAtStart: PerRunDetailRetryEntry,
    token: number,
    retryEpochAtStart: number,
  ): Promise<void> {
    try {
      const context = getDetailSyncContext();
      await useBotsStore.getState().syncActiveAndStaleRunDetails({
        ...context,
        runIds: [runId],
        skipExhausted: true,
      });
      if (disposed || retryEpochAtStart !== detailRetryEpoch) return;
      if (inflightDetailRetryRuns.get(runId)?.token !== token) return;
      if (detailRetryByRun.get(runId) !== entryAtStart) return;

      const afterStale = getStaleRunFingerprints();
      const botStateAfter = useBotsStore.getState();
      const afterFp = afterStale.get(runId);

      if (afterFp === undefined) {
        detailRetryByRun.delete(runId);
        if (botStateAfter.runDetailRetryExhaustedById[runId]) {
          useBotsStore.getState().setStaleDetailRetryExhausted([runId], false);
        }
        return;
      }

      if (afterFp !== entryAtStart.fingerprint) {
        detailRetryByRun.set(runId, {
          attempts: 0,
          nextRetryAt: now() + computeDetailRetryDelay(0),
          exhausted: false,
          fingerprint: afterFp,
          reconciledSummary: false,
        });
        if (botStateAfter.runDetailRetryExhaustedById[runId]) {
          useBotsStore.getState().setStaleDetailRetryExhausted([runId], false);
        }
        return;
      }

      entryAtStart.attempts += 1;

      // Only refresh full summaries if botRunGet succeeded without error yet detail
      // persistently disagrees with summary (at most once per run fingerprint).
      let needsSummaryReconcile = false;
      if (
        botStateAfter.runErrorById[runId] == null &&
        entryAtStart.attempts >= 2 &&
        !entryAtStart.reconciledSummary
      ) {
        entryAtStart.reconciledSummary = true;
        needsSummaryReconcile = true;
      }

      let newlyExhaustedFp: string | null = null;
      if (entryAtStart.attempts >= maxDetailRetries) {
        entryAtStart.exhausted = true;
        entryAtStart.nextRetryAt = Number.POSITIVE_INFINITY;
        newlyExhaustedFp = afterFp;
      } else {
        entryAtStart.nextRetryAt =
          now() + computeDetailRetryDelay(entryAtStart.attempts);
      }

      if (needsSummaryReconcile) {
        try {
          await useBotsStore
            .getState()
            .refreshSummaries(undefined, { skipDetailSync: true });
        } catch {
          // Best-effort reconciliation; bounded retry limit still caps execution.
        }
        if (disposed || retryEpochAtStart !== detailRetryEpoch) return;
        if (inflightDetailRetryRuns.get(runId)?.token !== token) return;
        if (detailRetryByRun.get(runId) !== entryAtStart) return;

        const afterSummaryStale = getStaleRunFingerprints();
        const fpAfterSummary = afterSummaryStale.get(runId);
        if (fpAfterSummary === undefined) {
          detailRetryByRun.delete(runId);
          newlyExhaustedFp = null;
          if (useBotsStore.getState().runDetailRetryExhaustedById[runId]) {
            useBotsStore
              .getState()
              .setStaleDetailRetryExhausted([runId], false);
          }
        } else if (fpAfterSummary !== entryAtStart.fingerprint) {
          detailRetryByRun.set(runId, {
            attempts: 0,
            nextRetryAt: now() + computeDetailRetryDelay(0),
            exhausted: false,
            fingerprint: fpAfterSummary,
            reconciledSummary: false,
          });
          newlyExhaustedFp = null;
          if (useBotsStore.getState().runDetailRetryExhaustedById[runId]) {
            useBotsStore
              .getState()
              .setStaleDetailRetryExhausted([runId], false);
          }
        }
      }

      if (newlyExhaustedFp !== null) {
        useBotsStore.getState().setStaleDetailRetryExhausted([runId], true, {
          [runId]: newlyExhaustedFp,
        });
      }
    } finally {
      if (inflightDetailRetryRuns.get(runId)?.token === token) {
        inflightDetailRetryRuns.delete(runId);
      }
      if (!disposed) {
        syncPollSchedule();
        syncDetailRetrySchedule();
      }
    }
  }

  function runDetailRetry(): void {
    if (disposed) return;
    if (isDocumentHidden()) {
      clearDetailRetryTimer();
      return;
    }

    const staleFingerprints = reconcilePerRunRetryEntries();
    if (staleFingerprints.size === 0) {
      clearDetailRetryTimer();
      return;
    }

    const currentNow = now();
    const botStateBefore = useBotsStore.getState();
    const dueEntries: Array<{
      runId: BotRunId;
      entry: PerRunDetailRetryEntry;
      token: number;
    }> = [];

    for (const [runId, entry] of detailRetryByRun) {
      if (entry.exhausted) continue;
      if (entry.nextRetryAt > currentNow) continue;
      const currentFp = staleFingerprints.get(runId);
      if (currentFp === undefined) continue;
      if (isRunDetailInFlight(botStateBefore, runId, currentFp)) {
        continue;
      }
      attemptedDetailFpByRun.set(runId, currentFp);
      const token = ++detailFetchTokenSeq;
      inflightDetailRetryRuns.set(runId, {
        token,
        fingerprint: currentFp,
      });
      dueEntries.push({ runId, entry, token });
    }

    if (dueEntries.length === 0) {
      syncDetailRetrySchedule();
      return;
    }

    const retryEpochAtStart = detailRetryEpoch;
    for (const { runId, entry, token } of dueEntries) {
      void runDetailRetryForRun(runId, entry, token, retryEpochAtStart);
    }

    // Immediately re-arm the timer for any other non-due runs so one hanging
    // retry request never delays unrelated runs' backoff schedules.
    syncDetailRetrySchedule();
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

    const preExistingRetryFp = new Map<BotRunId, string>();
    for (const [runId, entry] of detailRetryByRun) {
      preExistingRetryFp.set(runId, entry.fingerprint);
    }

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

      // Reconcile per-run retry state against freshly fetched summaries before
      // syncing details:
      // - For all refresh sources (including resume/manual/initial), skip runs
      //   whose current fingerprint has already been attempted or entered
      //   active backoff / exhaustion while botList was pending so a late
      //   same-fingerprint botList never fires a duplicate botRunGet right
      //   before a scheduled backoff deadline or past the exhaustion cap.
      // - For background poll/event refreshes, also skip runs that were already
      //   scheduled for retry on this fingerprint before botList started so
      //   another active Bot's 3s poll never preempts an awaiting retry.
      // - Fast resume/manual refreshes (before the 1s retry timer fires) and
      //   newly discovered fingerprints (whose old entries were cleared by
      //   reconcilePerRunRetryEntries) remain unexcluded and fetch immediately.
      const staleFingerprints = reconcilePerRunRetryEntries();
      const excludeRunIds = new Set<BotRunId>();
      const isBackgroundRefresh = source === "poll" || source === "event";
      for (const [runId, currentFp] of staleFingerprints) {
        const entry = detailRetryByRun.get(runId);
        const alreadyAttemptedOrBackedOff =
          attemptedDetailFpByRun.get(runId) === currentFp ||
          (entry !== undefined &&
            entry.fingerprint === currentFp &&
            (entry.exhausted || entry.attempts > 0));
        if (
          alreadyAttemptedOrBackedOff ||
          (isBackgroundRefresh && preExistingRetryFp.get(runId) === currentFp)
        ) {
          excludeRunIds.add(runId);
        }
      }

      // Dispatch eligible stale/active Run detail fetches independently per runId
      // so a single hanging botRunGet never blocks summary refresh completion,
      // active-run polling, broker reconciliation, or unrelated Runs' retries.
      const context = getDetailSyncContext();
      const botState = useBotsStore.getState();
      const retryableStaleIds = new Set(
        selectRetryableStaleRunDetailIds(botState, context),
      );
      const runsToFetch: Array<{ runId: BotRunId; fingerprint: string }> = [];
      for (const [runId, fp] of staleFingerprints) {
        if (excludeRunIds.has(runId)) continue;
        if (!retryableStaleIds.has(runId)) continue;
        if (isRunDetailInFlight(botState, runId, fp)) {
          continue;
        }
        runsToFetch.push({ runId, fingerprint: fp });
      }

      for (const { runId, fingerprint } of runsToFetch) {
        launchBackgroundDetailFetch(runId, fingerprint, context);
      }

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
    resetDetailRetryState();
    syncDetailRetrySchedule();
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
          const targetRunId = state.manualDetailRefreshRunId;
          if (targetRunId) {
            detailRetryByRun.delete(targetRunId);
            attemptedDetailFpByRun.delete(targetRunId);
            inflightDetailFetchRuns.delete(targetRunId);
            inflightDetailRetryRuns.delete(targetRunId);
          } else {
            detailRetryByRun.clear();
            attemptedDetailFpByRun.clear();
            inflightDetailFetchRuns.clear();
            inflightDetailRetryRuns.clear();
            clearDetailRetryTimer();
          }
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
    resetDetailRetryState();
    syncDetailRetrySchedule();
    void runSummaryRefresh("manual");
  }

  function resetDetailRetry() {
    if (disposed) return;
    resetDetailRetryState();
    syncDetailRetrySchedule();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    detailRetryEpoch += 1;
    clearPollTimer();
    clearCoalesceTimer();
    clearDetailRetryTimer();
    detailRetryByRun.clear();
    attemptedDetailFpByRun.clear();
    inflightDetailFetchRuns.clear();
    inflightDetailRetryRuns.clear();
    lastSeqByTask.clear();
    lastTaskStatusByTask.clear();
    while (cleanups.length > 0) {
      const stop = cleanups.pop();
      stop?.();
    }
  }

  function getDebugState(): BotShellSyncDebugState {
    let maxAttempts = 0;
    let anyExhausted = false;
    const exhaustedDetailRunIds: BotRunId[] = [];
    const detailRetryAttemptsByRun: Record<BotRunId, number> = {};
    for (const [runId, entry] of detailRetryByRun) {
      detailRetryAttemptsByRun[runId] = entry.attempts;
      if (entry.attempts > maxAttempts) {
        maxAttempts = entry.attempts;
      }
      if (entry.exhausted) {
        anyExhausted = true;
        exhaustedDetailRunIds.push(runId);
      }
    }
    return {
      disposed,
      hasPollTimer: pollTimer !== null,
      hasCoalesceTimer: coalesceTimer !== null,
      hasDetailRetryTimer: detailRetryTimer !== null,
      consecutiveErrors,
      pollPausedOnErrors,
      detailRetryAttempts: maxAttempts,
      detailRetryExhausted: anyExhausted,
      exhaustedDetailRunIds,
      detailRetryAttemptsByRun,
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
