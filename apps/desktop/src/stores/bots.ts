import {
  BOT_EMPTY_MEMORY_REVISION,
  type BotId,
  type BotMemory,
  type BotPendingAction,
  type BotPendingKind,
  type BotPlanConfirmItem,
  type BotProfile,
  type BotReasonCode,
  type BotReconcileAction,
  type BotRun,
  type BotRunCursor,
  type BotRunId,
  type BotRunMode,
  type BotRunPage,
  type BotRunStatus,
  type BotRunSummary,
  type BotSaveInput,
  type BotStepStatus,
  type BotStopReport,
  type BotSummary,
  type TaskId,
} from "@braid/protocol-ts";
import { ulid } from "ulid";
import { create } from "zustand";
import { api, type BraidApi } from "../lib/ipc";

/** Recommended fallback polling interval (ms) while any Bot has an active Run. */
export const BOT_ACTIVE_POLL_INTERVAL_MS = 3_000;

const UTF8_ENCODER = new TextEncoder();

/** Returns exact UTF-8 byte length matching Rust `str::len`. */
export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/** Returns whether a BotRunStatus occupies the Bot's exclusive execution slot. */
export function isBotRunActiveStatus(status: BotRunStatus): boolean {
  return (
    status === "planning" ||
    status === "awaitingPlan" ||
    status === "executing" ||
    status === "cancelling" ||
    status === "reconciling"
  );
}

/** Returns whether a BotStepStatus is still active/unsettled. */
export function isBotStepActiveStatus(status: BotStepStatus): boolean {
  return (
    status === "reserved" ||
    status === "preparing" ||
    status === "running" ||
    status === "waitingApproval" ||
    status === "waitingQuestion" ||
    status === "cancelling" ||
    status === "reconciling"
  );
}

const KNOWN_REASON_CODES: ReadonlySet<string> = new Set<BotReasonCode>([
  "revisionMismatch",
  "idempotencyConflict",
  "botDisabled",
  "botArchived",
  "activeRunExists",
  "invalidStateTransition",
  "workspaceMissing",
  "workspaceNotGit",
  "workspaceHostMismatch",
  "workspaceImmutable",
  "workspaceNoCommit",
  "targetNotFound",
  "targetUnavailable",
  "targetHostMismatch",
  "duplicateTargetKey",
  "isolationViolation",
  "worktreePrepareFailed",
  "validationFailed",
  "byteLimitExceeded",
  "secretDetected",
  "invalidMemoryPath",
  "memoryDecodeFailed",
  "memoryConflict",
  "planParseFailed",
  "planEmpty",
  "planDuplicateItemId",
  "planUnknownItemId",
  "planUnauthorizedTarget",
  "planLimitExceeded",
  "dailyStepLimitReached",
  "dailyTokenLimitReached",
  "tokenUsageIncomplete",
  "userCancelled",
  "botDisabledCancelled",
  "stepTimedOut",
  "turnMaxTokens",
  "turnRefusal",
  "turnError",
  "emptyResponse",
  "taskDeleted",
  "taskTakenOver",
  "reconciliationPending",
  "interruptedOnRestart",
  "stopUnverified",
]);

/** Structured client error parsed from BraidError or transport/timeout exceptions. */
export interface BotActionError {
  code: string;
  reasonCode: BotReasonCode | null;
  message: string;
  isTimeout: boolean;
}

/** Parses IPC BraidError (`[reasonCode] message`) or generic Error into a structured error. */
export function parseBotError(error: unknown): BotActionError {
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string"
      ? (error as { code: string }).code
      : "internal";

  const rawMessage =
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
      ? (error as { message: string }).message
      : error instanceof Error
        ? error.message
        : String(error ?? "Unknown error");

  let reasonCode: BotReasonCode | null = null;
  let message = rawMessage;
  const tagMatch = /^\[([a-zA-Z0-9_]+)\]\s*(.*)$/s.exec(rawMessage.trim());
  if (tagMatch && KNOWN_REASON_CODES.has(tagMatch[1])) {
    reasonCode = tagMatch[1] as BotReasonCode;
    message = tagMatch[2] || rawMessage;
  }

  const isTimeout =
    /timeout|timed out|deadline|ETIMEDOUT|ECONNRESET|network/i.test(
      rawMessage,
    ) || code === "timeout";

  return {
    code,
    reasonCode,
    message,
    isTimeout,
  };
}

/** Per-Bot isolated delegation composer draft and idempotent retry state. */
export interface BotComposerDraft {
  goal: string;
  mode: BotRunMode;
  pendingRequestId: string | null;
  pendingRequestKey: string | null;
  submitting: boolean;
  error: BotActionError | null;
}

export const EMPTY_COMPOSER_DRAFT: BotComposerDraft = Object.freeze({
  goal: "",
  mode: "answer",
  pendingRequestId: null,
  pendingRequestKey: null,
  submitting: false,
  error: null,
});

/** Paginated Run summary list cached per Bot. */
export interface BotRunPageState {
  items: BotRunSummary[];
  nextCursor: BotRunCursor | null;
  hasMore: boolean;
  loading: boolean;
  error: BotActionError | null;
}

/** Lightweight runtime snapshot for one Bot (exported for WP-160 sidebar/badges). */
export interface BotRuntimeSummary {
  isActive: boolean;
  status: BotRunStatus | null;
  pendingCount: number;
  pendingKind: BotPendingKind | null;
  workspaceMissing: boolean;
  enabled: boolean;
  archived: boolean;
}

function truncateGoalPreview(goal: string): string {
  const singleLine = goal.trim().replace(/\s+/g, " ");
  if (singleLine.length <= 80) return singleLine;
  return `${singleLine.slice(0, 77)}...`;
}

function buildRunSummaryFromRun(run: BotRun): BotRunSummary {
  const taskIds = run.steps
    .map((step) => step.taskId)
    .filter((id): id is TaskId => Boolean(id));
  const activeTaskIds = run.steps
    .filter(
      (step) => isBotStepActiveStatus(step.status) && Boolean(step.taskId),
    )
    .map((step) => step.taskId as TaskId);
  const completedStepCount = run.steps.filter(
    (step) => step.status === "completed",
  ).length;

  let pendingCount = 0;
  let pendingKind: BotPendingKind | undefined;
  for (const step of run.steps) {
    if (step.status === "waitingApproval") {
      pendingCount += 1;
      pendingKind ??= "approval";
    } else if (step.status === "waitingQuestion") {
      pendingCount += 1;
      pendingKind ??= "question";
    } else if (step.status === "reconciling") {
      pendingCount += 1;
      pendingKind ??= "reconcile";
    }
  }
  if (run.status === "awaitingPlan") {
    pendingCount += 1;
    pendingKind ??= "planConfirm";
  } else if (run.status === "reconciling" && pendingCount === 0) {
    pendingCount += 1;
    pendingKind ??= "reconcile";
  } else if (run.status === "review" && run.acceptedAt == null) {
    pendingCount += 1;
    pendingKind ??= "reviewAccept";
  }

  return {
    id: run.id,
    botId: run.botId,
    requestId: run.requestId,
    revision: run.revision,
    mode: run.mode,
    goalPreview: truncateGoalPreview(run.goal),
    status: run.status,
    ...(run.result ? { outcome: run.result.outcome } : {}),
    ...(run.reasonCode ? { reasonCode: run.reasonCode } : {}),
    stepCount: run.steps.length,
    completedStepCount,
    pendingCount,
    ...(pendingKind ? { pendingKind } : {}),
    taskIds,
    activeTaskIds,
    verificationStatus: run.result?.verificationStatus ?? "unverified",
    ...(run.acceptedAt != null ? { acceptedAt: run.acceptedAt } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

function sortRunSummariesDesc(
  items: readonly BotRunSummary[],
): BotRunSummary[] {
  return [...items].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
  });
}

function mergeRunSummaryList(
  existing: readonly BotRunSummary[],
  incoming: readonly BotRunSummary[],
): BotRunSummary[] {
  const byId = new Map<BotRunId, BotRunSummary>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    const prev = byId.get(item.id);
    if (!prev || item.revision >= prev.revision) {
      byId.set(item.id, item);
    }
  }
  return sortRunSummariesDesc([...byId.values()]);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isRunSummaryFresher(
  existing: BotRunSummary,
  incoming: BotRunSummary,
): boolean {
  if (incoming.revision !== existing.revision) {
    return incoming.revision > existing.revision;
  }
  return (
    incoming.status !== existing.status ||
    incoming.updatedAt > existing.updatedAt ||
    incoming.stepCount !== existing.stepCount ||
    incoming.completedStepCount !== existing.completedStepCount ||
    incoming.pendingCount !== existing.pendingCount ||
    incoming.pendingKind !== existing.pendingKind ||
    incoming.acceptedAt !== existing.acceptedAt ||
    !sameStringList(existing.activeTaskIds, incoming.activeTaskIds) ||
    !sameStringList(existing.taskIds, incoming.taskIds)
  );
}

/**
 * Compares persisted fields derived from a `BotRun` detail against an authoritative
 * `BotRunSummary`. For active runs (`isBotRunActiveStatus(summaryRun.status)`),
 * live `ApprovalBroker` / `QuestionBroker` enrichment from `bot_list` can raise
 * `pendingCount` / `pendingKind` before SQLite step persistence catches up, so
 * differences ONLY in `pendingCount` / `pendingKind` on an active run do not mark
 * a same-version persisted detail stale. All persisted fields — and non-active
 * pending drift — remain strictly verified.
 */
function isPersistedRunSummaryBehind(
  detailSummary: BotRunSummary,
  summaryRun: BotRunSummary,
): boolean {
  if (detailSummary.revision !== summaryRun.revision) {
    return summaryRun.revision > detailSummary.revision;
  }
  if (
    summaryRun.status !== detailSummary.status ||
    summaryRun.updatedAt > detailSummary.updatedAt ||
    summaryRun.stepCount !== detailSummary.stepCount ||
    summaryRun.completedStepCount !== detailSummary.completedStepCount ||
    summaryRun.acceptedAt !== detailSummary.acceptedAt ||
    !sameStringList(detailSummary.activeTaskIds, summaryRun.activeTaskIds) ||
    !sameStringList(detailSummary.taskIds, summaryRun.taskIds)
  ) {
    return true;
  }
  if (!isBotRunActiveStatus(summaryRun.status)) {
    return (
      summaryRun.pendingCount !== detailSummary.pendingCount ||
      summaryRun.pendingKind !== detailSummary.pendingKind
    );
  }
  return false;
}

/**
 * Preserves live-broker `pendingCount` / `pendingKind` overlay when hydrating a
 * same-run, same-revision active snapshot whose persisted step status has not yet
 * recorded the live approval/question request.
 */
function preserveLiveBrokerPending(
  base: BotRunSummary,
  existing: BotRunSummary | null | undefined,
): BotRunSummary {
  if (
    !existing ||
    existing.id !== base.id ||
    existing.revision !== base.revision ||
    !isBotRunActiveStatus(base.status) ||
    !isBotRunActiveStatus(existing.status)
  ) {
    return base;
  }
  if (existing.pendingCount > base.pendingCount) {
    const preservedKind = existing.pendingKind ?? base.pendingKind;
    return {
      ...base,
      pendingCount: existing.pendingCount,
      ...(preservedKind ? { pendingKind: preservedKind } : {}),
    };
  }
  if (
    existing.pendingCount === base.pendingCount &&
    existing.pendingKind &&
    !base.pendingKind
  ) {
    return {
      ...base,
      pendingKind: existing.pendingKind,
    };
  }
  return base;
}

function pickFresherRunSummary(
  base: BotRunSummary,
  candidate: BotRunSummary | undefined,
): BotRunSummary {
  if (!candidate || candidate.id !== base.id) return base;
  if (candidate.revision !== base.revision) {
    return candidate.revision > base.revision ? candidate : base;
  }
  if (candidate.updatedAt !== base.updatedAt) {
    return candidate.updatedAt > base.updatedAt ? candidate : base;
  }
  if (
    isBotRunActiveStatus(base.status) &&
    !isBotRunActiveStatus(candidate.status)
  ) {
    return candidate;
  }
  if (
    !isBotRunActiveStatus(base.status) &&
    isBotRunActiveStatus(candidate.status)
  ) {
    return base;
  }
  if (base.acceptedAt == null && candidate.acceptedAt != null) {
    return candidate;
  }
  if (base.acceptedAt != null && candidate.acceptedAt == null) {
    return base;
  }
  if (candidate.completedStepCount !== base.completedStepCount) {
    return candidate.completedStepCount > base.completedStepCount
      ? candidate
      : base;
  }
  if (candidate.stepCount !== base.stepCount) {
    return candidate.stepCount > base.stepCount ? candidate : base;
  }
  return base;
}

/** Tracks in-flight background `loadRunDetail` promises for same-fingerprint deduplication without interfering with manual-then-background superseding races. */
const backgroundRunDetailPromises = new WeakSet<Promise<BotRun | null>>();

/** Fingerprint marker used when a cached Run has exited `summary.currentRun`. */
export const EXITED_RUN_SUMMARY_FINGERPRINT = "exited";

/**
 * Computes a deterministic fingerprint for an authoritative `BotRunSummary`
 * covering revision, status, updated timestamp, and step/pending counts.
 * Returns `"exited"` when the run is no longer present as `summary.currentRun`.
 */
export function computeRunSummaryFingerprint(
  summaryRun: BotRunSummary | null | undefined,
): string {
  if (!summaryRun) return EXITED_RUN_SUMMARY_FINGERPRINT;
  return `${summaryRun.revision}:${summaryRun.status}:${summaryRun.updatedAt}:${summaryRun.completedStepCount}/${summaryRun.stepCount}:${summaryRun.pendingCount}`;
}

/** Optional UI selection context used to evaluate stale or missing Run details. */
export interface StaleRunDetailContext {
  selectedBotId?: BotId | null;
  selectedRunId?: BotRunId | null;
}

/** Options controlling background stale Run detail synchronization. */
export interface SyncRunDetailsOptions extends StaleRunDetailContext {
  /**
   * Skip runs that have already exhausted automatic retries for their current
   * authoritative summary fingerprint. Defaults to `true`.
   */
  skipExhausted?: boolean;
  /**
   * Optional allow-list of Run IDs to sync (used by per-run backoff timers so
   * one run's timer never fetches unrelated runs).
   */
  runIds?: readonly BotRunId[];
  /**
   * Optional exclude-list of Run IDs (e.g. runs currently waiting in their own
   * per-run backoff window under an unchanged summary fingerprint).
   */
  excludeRunIds?: ReadonlySet<BotRunId>;
}

/** Returns whether a locally cached BotRun lags behind an authoritative BotRunSummary. */
export function isCachedRunStale(
  cached: BotRun,
  summaryRun: BotRunSummary,
): boolean {
  if (cached.revision > summaryRun.revision) return false;
  if (cached.revision < summaryRun.revision) return true;
  if (cached.status !== summaryRun.status) return true;
  if (cached.updatedAt < summaryRun.updatedAt) return true;
  const cachedSummary = buildRunSummaryFromRun(cached);
  return isPersistedRunSummaryBehind(cachedSummary, summaryRun);
}

function collectStaleRunDetailTargets(
  state: BotsState,
  context?: StaleRunDetailContext,
): Map<BotRunId, number> {
  const selectedBotIds = new Set<BotId>();
  if (state.selectedBotId) selectedBotIds.add(state.selectedBotId);
  if (context?.selectedBotId) selectedBotIds.add(context.selectedBotId);

  const targets = new Map<BotRunId, number>();
  const summaryByBot = new Map<BotId, BotSummary>();
  const currentRunByBot = new Map<BotId, BotRunSummary>();

  for (const summary of state.summaries) {
    summaryByBot.set(summary.id, summary);
    const cur = summary.currentRun;
    if (!cur) continue;
    currentRunByBot.set(summary.id, cur);

    const cached = state.runsById[cur.id];
    if (cached) {
      if (isCachedRunStale(cached, cur)) {
        targets.set(cur.id, cur.revision);
      }
    } else if (selectedBotIds.has(summary.id)) {
      targets.set(cur.id, cur.revision);
    }
  }

  // Always pull terminal/latest detail for locally cached active runs whose Bot's
  // authoritative summary shows the run exited currentRun or left active status.
  for (const run of Object.values(state.runsById)) {
    if (!run || !isBotRunActiveStatus(run.status)) continue;
    if (!summaryByBot.has(run.botId)) continue;
    const cur = currentRunByBot.get(run.botId);
    if (!cur || cur.id !== run.id || !isBotRunActiveStatus(cur.status)) {
      if (!targets.has(run.id)) {
        targets.set(
          run.id,
          cur && cur.id === run.id
            ? Math.max(cur.revision, run.revision + 1)
            : run.revision + 1,
        );
      }
    } else if (isCachedRunStale(run, cur)) {
      targets.set(run.id, cur.revision);
    }
  }

  const selectedRunId = context?.selectedRunId ?? state.selectedRunId;
  if (selectedRunId) {
    const selectedRun = state.runsById[selectedRunId];
    if (selectedRun && isBotRunActiveStatus(selectedRun.status)) {
      const cur = currentRunByBot.get(selectedRun.botId);
      if (
        cur &&
        cur.id === selectedRunId &&
        isCachedRunStale(selectedRun, cur)
      ) {
        targets.set(selectedRunId, cur.revision);
      }
    }
  }

  return targets;
}

function shouldReplaceSummaryCurrentRun(
  current: BotRunSummary | null | undefined,
  incoming: BotRunSummary,
): boolean {
  if (!current) return true;
  if (current.id === incoming.id) {
    return incoming.revision >= current.revision;
  }
  if (isBotRunActiveStatus(incoming.status)) {
    return true;
  }
  if (isBotRunActiveStatus(current.status)) {
    return false;
  }
  if (incoming.createdAt !== current.createdAt) {
    return incoming.createdAt > current.createdAt;
  }
  return incoming.id > current.id;
}

function appendMemoryExcerpt(base: string, excerpt: string): string {
  const trimmedExcerpt = excerpt.trim();
  if (!trimmedExcerpt) return base;
  const trimmedBase = base.trimEnd();
  if (!trimmedBase) return `${trimmedExcerpt}\n`;
  return `${trimmedBase}\n\n${trimmedExcerpt}\n`;
}

/** Optional flags controlling conflict and clear handling when saving Bot long-term memory. */
export interface SaveMemoryOptions {
  /**
   * Explicitly confirms overwriting an externally updated MEMORY.md after the
   * latest disk version has been loaded and presented for review.
   */
  allowOverwriteConflict?: boolean;
  /**
   * Marks an explicit Clear Memory operation (`markdown === ""`) so the editor
   * draft stays intact until the server confirms the clear and is never wiped
   * on conflict or error.
   */
  clear?: boolean;
}

export interface BotsState {
  summaries: BotSummary[];
  includeArchived: boolean;
  summariesLoading: boolean;
  summariesReady: boolean;
  summariesError: BotActionError | null;

  selectedBotId: BotId | null;
  selectedRunId: BotRunId | null;

  profilesById: Record<BotId, BotProfile | undefined>;
  profileLoadingById: Record<BotId, boolean>;
  profileErrorById: Record<BotId, BotActionError | null>;

  runsPagesByBot: Record<BotId, BotRunPageState | undefined>;
  runsById: Record<BotRunId, BotRun | undefined>;
  runLoadingById: Record<BotRunId, boolean>;
  /** Authoritative summary fingerprint targeted by the latest in-flight `loadRunDetail` request. */
  runLoadingTargetFingerprintById: Record<BotRunId, string | undefined>;
  runErrorById: Record<BotRunId, BotActionError | null>;
  runDetailRetryExhaustedById: Record<BotRunId, boolean>;
  /** Summary fingerprint recorded when each Run exhausted automatic detail retries. */
  runDetailExhaustedFingerprintById: Record<BotRunId, string | undefined>;
  /** Authoritative summary fingerprint recorded when detail hydration was rejected as stale. */
  runDetailStaleRejectedFingerprintById: Record<BotRunId, string | undefined>;
  manualDetailRefreshSeq: number;
  manualDetailRefreshRunId: BotRunId | null;

  memoryByBot: Record<BotId, BotMemory | undefined>;
  memoryLoadingByBot: Record<BotId, boolean>;
  memorySavingByBot: Record<BotId, boolean>;
  memoryErrorByBot: Record<BotId, BotActionError | null>;
  memoryDraftByBot: Record<BotId, string | undefined>;
  /** Revision the user's current unsaved draft was based on; never silently bumped on external conflict. */
  memoryBaseRevisionByBot: Record<BotId, string | undefined>;
  memoryConflictByBot: Record<BotId, boolean>;
  /** True when `memoryByBot[botId]` already holds the latest disk version for an active conflict. */
  memoryConflictServerLoadedByBot: Record<BotId, boolean>;
  memoryStaleByBot: Record<BotId, boolean>;
  memoryDraftFromResultByBot: Record<BotId, boolean>;

  draftsByBot: Record<BotId, BotComposerDraft | undefined>;

  confirmingRunIds: Record<BotRunId, boolean>;
  cancellingRunIds: Record<BotRunId, boolean>;
  acceptingRunIds: Record<BotRunId, boolean>;
  reconcilingRunIds: Record<BotRunId, boolean>;
  savingBotIds: Record<string, boolean>;
  stoppingAll: boolean;
  lastStopReport: BotStopReport | null;
  /** Non-active statuses authoritatively confirmed by `botStopAll()` per run until a non-active `BotRun` snapshot lands. */
  stopConfirmedNonActiveStatusByRunId: Record<
    BotRunId,
    BotRunStatus | undefined
  >;
  runActionErrorById: Record<BotRunId, BotActionError | null>;

  /** Injects a custom BraidApi client (primarily for tests/embedding; pass null to restore default). */
  setApi: (client: BraidApi | null) => void;
  /** Resets all store state, in-flight deduplication handles, and sequence counters. */
  reset: () => void;

  /** Loads Bot summaries (never fetches botMemoryGet). */
  loadSummaries: (includeArchived?: boolean) => Promise<BotSummary[]>;
  /** Deduplicated summary refresh; discards out-of-order stale responses. */
  refreshSummaries: (
    includeArchived?: boolean,
    options?: { skipDetailSync?: boolean },
  ) => Promise<BotSummary[]>;
  /**
   * Synchronizes cached Run details against authoritative Bot summaries:
   * - Fetches details for stale cached runs or the currently selected Bot's currentRun.
   * - Pulls terminal details for any locally cached active Run that exited `summary.currentRun`.
   * - Skips runs that already exhausted automatic retries under their current unchanged
   *   summary fingerprint unless `options.skipExhausted === false`.
   */
  syncActiveAndStaleRunDetails: (
    options?: SyncRunDetailsOptions,
  ) => Promise<void>;
  /**
   * Updates automatic stale-detail retry exhaustion flags and their associated summary
   * fingerprints:
   * - When `exhausted` is omitted: replaces the exhausted set with `runIds`.
   * - When `exhausted` is `true`: marks `runIds` as exhausted without affecting other runs.
   * - When `exhausted` is `false`: clears `runIds` without affecting other runs.
   */
  setStaleDetailRetryExhausted: (
    runIds: readonly BotRunId[],
    exhausted?: boolean,
    fingerprintsById?: Readonly<Record<BotRunId, string>>,
  ) => void;

  selectBot: (botId: BotId | null) => void;
  selectRun: (runId: BotRunId | null) => void;

  loadBotDetail: (botId: BotId) => Promise<BotProfile | null>;
  loadRuns: (
    botId: BotId,
    reset?: boolean,
    limit?: number,
  ) => Promise<BotRunPage | null>;
  loadMoreRuns: (botId: BotId, limit?: number) => Promise<BotRunPage | null>;
  loadRunDetail: (
    runId: BotRunId,
    options?: { background?: boolean; targetFingerprint?: string },
  ) => Promise<BotRun | null>;

  saveBot: (input: BotSaveInput) => Promise<BotProfile>;

  /** Lazy memory load invoked only when the user opens the Memory tab or clicks Reload. */
  loadMemory: (
    botId: BotId,
    options?: { preserveDraft?: boolean },
  ) => Promise<BotMemory | null>;
  setMemoryDraft: (botId: BotId, markdown: string) => void;
  discardMemoryDraft: (botId: BotId) => void;
  /** Appends an excerpt into the Bot's editable Memory draft without saving. */
  appendToMemoryDraft: (botId: BotId, excerpt: string) => void;
  saveMemory: (
    botId: BotId,
    markdown: string,
    expectedRevision?: string,
    options?: SaveMemoryOptions,
  ) => Promise<BotMemory>;

  setDraft: (botId: BotId, patch: { goal?: string; mode?: BotRunMode }) => void;
  clearDraftError: (botId: BotId) => void;

  startRun: (botId: BotId, mode: BotRunMode, goal: string) => Promise<BotRun>;
  confirmPlan: (
    runId: BotRunId,
    expectedRevision: number,
    items: BotPlanConfirmItem[],
  ) => Promise<BotRun>;
  cancelRun: (runId: BotRunId) => Promise<BotRun>;
  stopAll: () => Promise<BotStopReport>;
  acceptRun: (runId: BotRunId, expectedRevision: number) => Promise<BotRun>;
  reconcileRun: (
    runId: BotRunId,
    expectedRevision: number,
    action: BotReconcileAction,
  ) => Promise<BotRun>;
  clearRunActionError: (runId: BotRunId) => void;
}

const initialStateData = () => ({
  summaries: [] as BotSummary[],
  includeArchived: false,
  summariesLoading: false,
  summariesReady: false,
  summariesError: null as BotActionError | null,
  selectedBotId: null as BotId | null,
  selectedRunId: null as BotRunId | null,
  profilesById: {} as Record<BotId, BotProfile | undefined>,
  profileLoadingById: {} as Record<BotId, boolean>,
  profileErrorById: {} as Record<BotId, BotActionError | null>,
  runsPagesByBot: {} as Record<BotId, BotRunPageState | undefined>,
  runsById: {} as Record<BotRunId, BotRun | undefined>,
  runLoadingById: {} as Record<BotRunId, boolean>,
  runLoadingTargetFingerprintById: {} as Record<BotRunId, string | undefined>,
  runErrorById: {} as Record<BotRunId, BotActionError | null>,
  runDetailRetryExhaustedById: {} as Record<BotRunId, boolean>,
  runDetailExhaustedFingerprintById: {} as Record<BotRunId, string | undefined>,
  runDetailStaleRejectedFingerprintById: {} as Record<
    BotRunId,
    string | undefined
  >,
  manualDetailRefreshSeq: 0,
  manualDetailRefreshRunId: null as BotRunId | null,
  memoryByBot: {} as Record<BotId, BotMemory | undefined>,
  memoryLoadingByBot: {} as Record<BotId, boolean>,
  memorySavingByBot: {} as Record<BotId, boolean>,
  memoryErrorByBot: {} as Record<BotId, BotActionError | null>,
  memoryDraftByBot: {} as Record<BotId, string | undefined>,
  memoryBaseRevisionByBot: {} as Record<BotId, string | undefined>,
  memoryConflictByBot: {} as Record<BotId, boolean>,
  memoryConflictServerLoadedByBot: {} as Record<BotId, boolean>,
  memoryStaleByBot: {} as Record<BotId, boolean>,
  memoryDraftFromResultByBot: {} as Record<BotId, boolean>,
  draftsByBot: {} as Record<BotId, BotComposerDraft | undefined>,
  confirmingRunIds: {} as Record<BotRunId, boolean>,
  cancellingRunIds: {} as Record<BotRunId, boolean>,
  acceptingRunIds: {} as Record<BotRunId, boolean>,
  reconcilingRunIds: {} as Record<BotRunId, boolean>,
  savingBotIds: {} as Record<string, boolean>,
  stoppingAll: false,
  lastStopReport: null as BotStopReport | null,
  stopConfirmedNonActiveStatusByRunId: {} as Record<
    BotRunId,
    BotRunStatus | undefined
  >,
  runActionErrorById: {} as Record<BotRunId, BotActionError | null>,
});

/** Desktop Bot workspace state store with concurrency, revision, and draft-isolation guarantees. */
export const useBotsStore = create<BotsState>((set, get) => {
  let client: BraidApi = api;
  let storeEpoch = 0;

  let summariesReqSeq = 0;
  let latestAppliedSummariesSeq = 0;
  let mutationGeneration = 0;
  let inflightSummaries: {
    includeArchived: boolean;
    seq: number;
    mutationGen: number;
    promise: Promise<BotSummary[]>;
  } | null = null;

  const profileReqSeq = new Map<BotId, number>();
  const runsListReqSeq = new Map<BotId, number>();
  const runDetailReqSeq = new Map<BotRunId, number>();
  const memoryReqSeq = new Map<BotId, number>();
  const pendingMemoryExcerpts = new Map<BotId, string>();
  const memoryDraftVersion = new Map<BotId, number>();
  const activeClearSessions = new Map<
    BotId,
    {
      saveToken: number;
      appendedExcerpts: string;
      manuallyEdited: boolean;
    }
  >();
  let memoryClearSaveTokenSeq = 0;
  /** Unified monotonic logical clock ordering botList, botGet, loadMemory, and saveMemory observations per Bot. */
  let memoryRevClock = 0;
  const memoryRevAppliedAt = new Map<BotId, number>();
  /** Monotonic per-Bot counter bumped whenever any path applies a memory revision observation. */
  const memoryRevApplySeq = new Map<BotId, number>();
  /** At most one lightweight botGet re-verification in flight per Bot when overlapping metadata disagrees with an open conflict preview. */
  const inflightMemoryReverifications = new Map<
    BotId,
    {
      promise: Promise<void>;
      revAtStart: string | undefined;
      triggeredByRevs: Set<string>;
      taintedByNewDisagreement: boolean;
      sawRepeatedDisagreementWhileInFlight: boolean;
    }
  >();

  function recordMemoryRevApplied(
    botId: BotId,
    appliedClock: number,
    appliedRev?: string,
    fromReverify = false,
  ) {
    memoryRevAppliedAt.set(botId, appliedClock);
    memoryRevApplySeq.set(botId, (memoryRevApplySeq.get(botId) ?? 0) + 1);
    if (!fromReverify && appliedRev !== undefined) {
      const active = inflightMemoryReverifications.get(botId);
      if (
        active &&
        active.revAtStart !== undefined &&
        appliedRev !== active.revAtStart
      ) {
        active.taintedByNewDisagreement = true;
      }
    }
  }

  function taintInflightMemoryReverification(
    botId: BotId,
    observedMemRev: string,
  ) {
    const active = inflightMemoryReverifications.get(botId);
    if (!active) return;
    if (!active.triggeredByRevs.has(observedMemRev)) {
      active.taintedByNewDisagreement = true;
    } else {
      active.sawRepeatedDisagreementWhileInFlight = true;
    }
  }

  function bumpMemoryDraftVersion(botId: BotId): number {
    const next = (memoryDraftVersion.get(botId) ?? 0) + 1;
    memoryDraftVersion.set(botId, next);
    return next;
  }

  const startingBots = new Set<BotId>();
  const inflightConfirms = new Map<BotRunId, Promise<BotRun>>();
  const inflightCancels = new Map<BotRunId, Promise<BotRun>>();
  const inflightAccepts = new Map<BotRunId, Promise<BotRun>>();
  const inflightReconciles = new Map<BotRunId, Promise<BotRun>>();
  const inflightSyncDetails = new Map<
    BotRunId,
    {
      targetRevision: number;
      targetFingerprint: string;
      promise: Promise<BotRun | null>;
    }
  >();
  let inflightStopAll: Promise<BotStopReport> | null = null;
  const inflightRunDetails = new Map<
    BotRunId,
    {
      seq: number;
      targetFingerprint: string;
      promise: Promise<BotRun | null>;
    }
  >();
  /** Per-run minimum `runDetailReqSeq` boundary invalidated by `stopAll()`. */
  const stopInvalidatedDetailSeq = new Map<BotRunId, number>();

  function clearInternalTracking() {
    storeEpoch += 1;
    summariesReqSeq = 0;
    latestAppliedSummariesSeq = 0;
    mutationGeneration = 0;
    inflightSummaries = null;
    profileReqSeq.clear();
    runsListReqSeq.clear();
    runDetailReqSeq.clear();
    memoryReqSeq.clear();
    pendingMemoryExcerpts.clear();
    memoryDraftVersion.clear();
    activeClearSessions.clear();
    memoryRevClock = 0;
    memoryRevAppliedAt.clear();
    memoryRevApplySeq.clear();
    inflightMemoryReverifications.clear();
    startingBots.clear();
    inflightConfirms.clear();
    inflightCancels.clear();
    inflightAccepts.clear();
    inflightReconciles.clear();
    inflightSyncDetails.clear();
    inflightStopAll = null;
    inflightRunDetails.clear();
    stopInvalidatedDetailSeq.clear();
  }

  function applyRunSnapshot(
    run: BotRun,
    selectIfCurrentBot = false,
    options?: { invalidateInflightDetail?: boolean },
  ) {
    const invalidateInflightDetail =
      options?.invalidateInflightDetail !== false;
    const existingBefore = get().runsById[run.id];
    if (existingBefore && run.revision < existingBefore.revision) {
      return;
    }
    if (invalidateInflightDetail) {
      runDetailReqSeq.set(run.id, (runDetailReqSeq.get(run.id) ?? 0) + 1);
      inflightSyncDetails.delete(run.id);
      inflightRunDetails.delete(run.id);
    }

    set((state) => {
      const existing = state.runsById[run.id];
      if (existing && run.revision < existing.revision) {
        return {};
      }
      const nextSummary = buildRunSummaryFromRun(run);
      const summaryIdx = state.summaries.findIndex(
        (item) => item.id === run.botId,
      );
      const currentSummary =
        summaryIdx >= 0 ? state.summaries[summaryIdx] : undefined;
      const summaryRunWithLivePending = preserveLiveBrokerPending(
        nextSummary,
        currentSummary?.currentRun,
      );
      const existingPage = state.runsPagesByBot[run.botId];
      const existingPageItem = existingPage?.items.find(
        (item) => item.id === run.id,
      );
      const pageSummary = preserveLiveBrokerPending(
        summaryRunWithLivePending,
        existingPageItem,
      );
      const nextPage: BotRunPageState = existingPage
        ? {
            ...existingPage,
            items: mergeRunSummaryList(existingPage.items, [pageSummary]),
          }
        : {
            items: [pageSummary],
            nextCursor: null,
            hasMore: false,
            loading: false,
            error: null,
          };

      let nextSummaries = state.summaries;
      if (currentSummary) {
        if (
          shouldReplaceSummaryCurrentRun(
            currentSummary.currentRun,
            summaryRunWithLivePending,
          )
        ) {
          const activeNow = isBotRunActiveStatus(run.status);
          const updatedSummary: BotSummary = {
            ...currentSummary,
            currentRun: summaryRunWithLivePending,
            activeTaskIds: activeNow
              ? summaryRunWithLivePending.activeTaskIds
              : [],
            updatedAt: Math.max(currentSummary.updatedAt, run.updatedAt),
          };
          nextSummaries = state.summaries.slice();
          nextSummaries[summaryIdx] = updatedSummary;
        }
      }

      const shouldSelect =
        selectIfCurrentBot && state.selectedBotId === run.botId;

      let nextExhausted = state.runDetailRetryExhaustedById;
      let nextExhaustedFp = state.runDetailExhaustedFingerprintById;
      if (nextExhausted[run.id] || nextExhaustedFp[run.id] !== undefined) {
        const { [run.id]: _clearedExhausted, ...restExhausted } = nextExhausted;
        const { [run.id]: _clearedFp, ...restFp } = nextExhaustedFp;
        nextExhausted = restExhausted;
        nextExhaustedFp = restFp;
      }

      let nextStaleRejectedFp = state.runDetailStaleRejectedFingerprintById;
      if (nextStaleRejectedFp[run.id] !== undefined) {
        const { [run.id]: _clearedStaleRejected, ...restStaleRejected } =
          nextStaleRejectedFp;
        nextStaleRejectedFp = restStaleRejected;
      }

      let nextStopConfirmed = state.stopConfirmedNonActiveStatusByRunId;
      if (
        !isBotRunActiveStatus(run.status) &&
        nextStopConfirmed[run.id] !== undefined
      ) {
        const { [run.id]: _clearedStopConfirmed, ...restStopConfirmed } =
          nextStopConfirmed;
        nextStopConfirmed = restStopConfirmed;
      }

      let detailInvalidationPatch:
        | {
            runLoadingById: Record<BotRunId, boolean>;
            runLoadingTargetFingerprintById: Record<
              BotRunId,
              string | undefined
            >;
            runErrorById: Record<BotRunId, BotActionError | null>;
          }
        | undefined;
      if (invalidateInflightDetail) {
        const { [run.id]: _clearedLoadingFp, ...restLoadingFp } =
          state.runLoadingTargetFingerprintById;
        detailInvalidationPatch = {
          runLoadingById: { ...state.runLoadingById, [run.id]: false },
          runLoadingTargetFingerprintById: restLoadingFp,
          runErrorById: { ...state.runErrorById, [run.id]: null },
        };
      }

      return {
        summaries: nextSummaries,
        runsById: {
          ...state.runsById,
          [run.id]: run,
        },
        runsPagesByBot: {
          ...state.runsPagesByBot,
          [run.botId]: nextPage,
        },
        runDetailRetryExhaustedById: nextExhausted,
        runDetailExhaustedFingerprintById: nextExhaustedFp,
        runDetailStaleRejectedFingerprintById: nextStaleRejectedFp,
        stopConfirmedNonActiveStatusByRunId: nextStopConfirmed,
        ...(shouldSelect ? { selectedRunId: run.id } : {}),
        ...(detailInvalidationPatch ?? {}),
      };
    });
  }

  /**
   * Performs a bounded lightweight `botGet` re-verification when an
   * overlapping earlier `botList`/`botGet` disagrees with an open conflict
   * preview. Allows at most one follow-up confirmation (`followUpDepth < 1`,
   * max 2 `botGet` total) if a repeated disagreeing revision arrives while the
   * initial check is in flight (which could reflect a `V1 -> V2 -> V1` disk
   * restore), failing closed on depth exhaustion. Never calls `botMemoryGet`
   * or mutates `profileLoadingById`.
   */
  function reverifyMemoryRevisionOnDisagreement(
    botId: BotId,
    epochAtStart: number,
    triggeredByRev?: string,
    followUpDepth = 0,
  ): Promise<void> {
    const existing = inflightMemoryReverifications.get(botId);
    if (existing) {
      if (triggeredByRev !== undefined) {
        if (!existing.triggeredByRevs.has(triggeredByRev)) {
          existing.taintedByNewDisagreement = true;
        } else {
          existing.sawRepeatedDisagreementWhileInFlight = true;
        }
      }
      return existing.promise;
    }

    const stateAtStart = get();
    const revAtStart =
      stateAtStart.summaries.find((item) => item.id === botId)
        ?.memoryRevision ??
      stateAtStart.profilesById[botId]?.memoryRevision ??
      stateAtStart.memoryByBot[botId]?.revision;
    const cachedRevAtStart = stateAtStart.memoryByBot[botId]?.revision;
    const applySeqAtStart = memoryRevApplySeq.get(botId) ?? 0;
    const verifyStartedAt = ++memoryRevClock;

    let request: Promise<BotProfile>;
    try {
      request = client.botGet(botId);
    } catch {
      return Promise.resolve();
    }

    const triggeredByRevs = new Set<string>();
    if (triggeredByRev !== undefined) {
      triggeredByRevs.add(triggeredByRev);
    }
    const record = {
      promise: Promise.resolve(),
      revAtStart,
      triggeredByRevs,
      taintedByNewDisagreement: false,
      sawRepeatedDisagreementWhileInFlight: false,
    };

    const promise = request
      .then((verifiedProfile) => {
        if (epochAtStart !== storeEpoch) return;
        let needsFollowUpConfirm = false;
        set((state) => {
          const lastMemApplied = memoryRevAppliedAt.get(botId) ?? 0;
          const currentKnownRev =
            state.summaries.find((item) => item.id === botId)?.memoryRevision ??
            state.profilesById[botId]?.memoryRevision ??
            state.memoryByBot[botId]?.revision;
          const cachedMem = state.memoryByBot[botId];
          const cachedChangedDuringVerify =
            cachedMem?.revision !== cachedRevAtStart;
          const applySeqChangedDuringVerify =
            (memoryRevApplySeq.get(botId) ?? 0) !== applySeqAtStart;
          const summaryChangedDuringVerify =
            currentKnownRev !== undefined &&
            (revAtStart !== undefined
              ? currentKnownRev !== revAtStart
              : applySeqChangedDuringVerify);

          // Case A: A causally newer loadMemory/saveMemory/metadata operation
          // or a reloaded cached preview superseded this verification.
          if (verifyStartedAt < lastMemApplied || cachedChangedDuringVerify) {
            return {};
          }

          // Case B: Another observation confirmed disk moved away from
          // revAtStart while verification was in flight (e.g. an earlier
          // botGet/botList read V3 after reverify read V2). Never roll
          // summaries/profiles back, clear memoryStale, or unlock the stale
          // preview.
          if (summaryChangedDuringVerify) {
            return {};
          }

          // Case C: While verification was in flight and returned the old
          // baseline revision, an overlapping read reported a brand-new unseen
          // revision (e.g. V3 while verification was triggered by V1 and held
          // V2). Refuse to re-unlock Adopt/Overwrite and mark stale so the
          // user explicitly reloads the latest disk content.
          if (
            record.taintedByNewDisagreement &&
            (verifiedProfile.memoryRevision === revAtStart ||
              (cachedMem !== undefined &&
                verifiedProfile.memoryRevision === cachedMem.revision))
          ) {
            const nextMemoryStaleByBot =
              cachedMem && !state.memoryStaleByBot[botId]
                ? { ...state.memoryStaleByBot, [botId]: true }
                : state.memoryStaleByBot;
            const nextMemoryConflictServerLoadedByBot = state
              .memoryConflictServerLoadedByBot[botId]
              ? {
                  ...state.memoryConflictServerLoadedByBot,
                  [botId]: false,
                }
              : state.memoryConflictServerLoadedByBot;
            if (
              nextMemoryStaleByBot === state.memoryStaleByBot &&
              nextMemoryConflictServerLoadedByBot ===
                state.memoryConflictServerLoadedByBot
            ) {
              return {};
            }
            return {
              memoryStaleByBot: nextMemoryStaleByBot,
              memoryConflictServerLoadedByBot:
                nextMemoryConflictServerLoadedByBot,
            };
          }

          // Case C2: While verification was in flight and returned the old
          // baseline revision, another overlapping read delivered a repeated
          // disagreeing revision (already in triggeredByRevs). Disk may have
          // been restored (V1 -> V2 -> V1) after this botGet read V2, or the
          // second read may be a true duplicate of pre-V2 V1. Perform at most
          // one bounded follow-up confirmation botGet; fail closed if depth is
          // exhausted so recursion/loops are impossible.
          if (
            record.sawRepeatedDisagreementWhileInFlight &&
            (verifiedProfile.memoryRevision === revAtStart ||
              (cachedMem !== undefined &&
                verifiedProfile.memoryRevision === cachedMem.revision))
          ) {
            if (followUpDepth < 1) {
              needsFollowUpConfirm = true;
              return {};
            }
            const nextMemoryStaleByBot =
              cachedMem && !state.memoryStaleByBot[botId]
                ? { ...state.memoryStaleByBot, [botId]: true }
                : state.memoryStaleByBot;
            const nextMemoryConflictServerLoadedByBot = state
              .memoryConflictServerLoadedByBot[botId]
              ? {
                  ...state.memoryConflictServerLoadedByBot,
                  [botId]: false,
                }
              : state.memoryConflictServerLoadedByBot;
            if (
              nextMemoryStaleByBot === state.memoryStaleByBot &&
              nextMemoryConflictServerLoadedByBot ===
                state.memoryConflictServerLoadedByBot
            ) {
              return {};
            }
            return {
              memoryStaleByBot: nextMemoryStaleByBot,
              memoryConflictServerLoadedByBot:
                nextMemoryConflictServerLoadedByBot,
            };
          }

          // Case D: No supersession, known revision matches baseline, and
          // result is untainted (or confirms a disk move away from baseline).
          recordMemoryRevApplied(
            botId,
            verifyStartedAt,
            verifiedProfile.memoryRevision,
            true,
          );

          let nextSummaries = state.summaries;
          const summaryIdx = state.summaries.findIndex(
            (item) => item.id === botId,
          );
          if (
            summaryIdx >= 0 &&
            state.summaries[summaryIdx].memoryRevision !==
              verifiedProfile.memoryRevision
          ) {
            nextSummaries = state.summaries.slice();
            nextSummaries[summaryIdx] = {
              ...state.summaries[summaryIdx],
              memoryRevision: verifiedProfile.memoryRevision,
            };
          }

          let nextProfilesById = state.profilesById;
          const existingProfile = state.profilesById[botId];
          if (
            existingProfile &&
            existingProfile.memoryRevision !== verifiedProfile.memoryRevision
          ) {
            nextProfilesById = {
              ...state.profilesById,
              [botId]: {
                ...existingProfile,
                memoryRevision: verifiedProfile.memoryRevision,
              },
            };
          }

          if (!cachedMem) {
            return {
              summaries: nextSummaries,
              profilesById: nextProfilesById,
            };
          }

          const matchesCached =
            cachedMem.revision === verifiedProfile.memoryRevision;
          let nextMemoryStaleByBot = state.memoryStaleByBot;
          let nextMemoryConflictByBot = state.memoryConflictByBot;
          let nextMemoryConflictServerLoadedByBot =
            state.memoryConflictServerLoadedByBot;

          if (matchesCached) {
            if (state.memoryStaleByBot[botId]) {
              nextMemoryStaleByBot = {
                ...state.memoryStaleByBot,
                [botId]: false,
              };
            }
            if (
              state.memoryConflictByBot[botId] &&
              !state.memoryConflictServerLoadedByBot[botId]
            ) {
              nextMemoryConflictServerLoadedByBot = {
                ...state.memoryConflictServerLoadedByBot,
                [botId]: true,
              };
            }
          } else {
            if (!state.memoryStaleByBot[botId]) {
              nextMemoryStaleByBot = {
                ...state.memoryStaleByBot,
                [botId]: true,
              };
            }
            if (state.memoryConflictServerLoadedByBot[botId]) {
              nextMemoryConflictServerLoadedByBot = {
                ...state.memoryConflictServerLoadedByBot,
                [botId]: false,
              };
            }
            const draft = state.memoryDraftByBot[botId];
            const hasUnsavedDraft =
              draft !== undefined && draft !== cachedMem.markdown;
            if (hasUnsavedDraft && !state.memoryConflictByBot[botId]) {
              nextMemoryConflictByBot = {
                ...state.memoryConflictByBot,
                [botId]: true,
              };
            }
          }

          return {
            summaries: nextSummaries,
            profilesById: nextProfilesById,
            memoryStaleByBot: nextMemoryStaleByBot,
            memoryConflictByBot: nextMemoryConflictByBot,
            memoryConflictServerLoadedByBot:
              nextMemoryConflictServerLoadedByBot,
          };
        });
        if (needsFollowUpConfirm && epochAtStart === storeEpoch) {
          if (inflightMemoryReverifications.get(botId) === record) {
            inflightMemoryReverifications.delete(botId);
          }
          return reverifyMemoryRevisionOnDisagreement(
            botId,
            epochAtStart,
            undefined,
            followUpDepth + 1,
          );
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (inflightMemoryReverifications.get(botId) === record) {
          inflightMemoryReverifications.delete(botId);
        }
      });

    record.promise = promise;
    inflightMemoryReverifications.set(botId, record);
    return promise;
  }

  function fetchSummariesInternal(
    includeArchived: boolean,
    deduplicate: boolean,
    skipDetailSync = false,
  ): Promise<BotSummary[]> {
    if (
      deduplicate &&
      inflightSummaries &&
      inflightSummaries.includeArchived === includeArchived &&
      inflightSummaries.mutationGen === mutationGeneration
    ) {
      return inflightSummaries.promise;
    }

    const epoch = storeEpoch;
    const seq = ++summariesReqSeq;
    const genAtStart = mutationGeneration;
    const memStartedAt = ++memoryRevClock;
    set({
      includeArchived,
      summariesLoading: true,
      summariesError: null,
    });

    const promise = client
      .botList(includeArchived)
      .then((list) => {
        // Apply any botList response whose generation and archive filter still
        // match and that has not been overtaken by an already-applied newer
        // response, even if a later botList started and failed or is pending.
        if (
          epoch !== storeEpoch ||
          seq < latestAppliedSummariesSeq ||
          genAtStart < mutationGeneration ||
          includeArchived !== get().includeArchived
        ) {
          return get().summaries;
        }
        latestAppliedSummariesSeq = seq;

        const botsToReverify = new Map<BotId, string>();
        const staleDisagreementRevs = new Map<BotId, string>();
        set((state) => {
          botsToReverify.clear();
          staleDisagreementRevs.clear();
          // Guard against reverting any single summary to a lower revision than locally cached mutations.
          const staleMemBotIds = new Set<BotId>();
          const disagreedConflictBotRevs = new Map<BotId, string>();
          const reconciled = list.map((summary) => {
            const cachedProfile = state.profilesById[summary.id];
            const cachedRun = summary.currentRun
              ? state.runsById[summary.currentRun.id]
              : undefined;
            const lastMemApplied = memoryRevAppliedAt.get(summary.id) ?? 0;
            const isMemCausallyStale = memStartedAt < lastMemApplied;
            const incomingMemRev = summary.memoryRevision;
            let nextSummary = summary;
            if (cachedProfile && cachedProfile.revision > summary.revision) {
              nextSummary = {
                ...nextSummary,
                revision: cachedProfile.revision,
                name: cachedProfile.name,
                avatar: cachedProfile.avatar,
                purpose: cachedProfile.purpose,
                enabled: cachedProfile.enabled,
                archived: cachedProfile.archived,
                workspaceMissing: cachedProfile.workspaceMissing,
                memoryRevision: cachedProfile.memoryRevision,
              };
            }
            if (isMemCausallyStale) {
              staleMemBotIds.add(summary.id);
              const preservedMemRev =
                state.summaries.find((item) => item.id === summary.id)
                  ?.memoryRevision ??
                cachedProfile?.memoryRevision ??
                state.memoryByBot[summary.id]?.revision ??
                nextSummary.memoryRevision;
              if (incomingMemRev !== preservedMemRev) {
                if (state.memoryConflictServerLoadedByBot[summary.id]) {
                  disagreedConflictBotRevs.set(summary.id, incomingMemRev);
                } else {
                  staleDisagreementRevs.set(summary.id, incomingMemRev);
                }
              }
              if (nextSummary.memoryRevision !== preservedMemRev) {
                nextSummary = {
                  ...nextSummary,
                  memoryRevision: preservedMemRev,
                };
              }
            }
            if (
              cachedRun &&
              nextSummary.currentRun &&
              cachedRun.revision > nextSummary.currentRun.revision
            ) {
              const fresherRunSummary = buildRunSummaryFromRun(cachedRun);
              nextSummary = {
                ...nextSummary,
                currentRun: fresherRunSummary,
                pendingCount: fresherRunSummary.pendingCount,
                pendingKind: fresherRunSummary.pendingKind,
                activeTaskIds: fresherRunSummary.activeTaskIds,
              };
            }
            return nextSummary;
          });

          let nextRunsPagesByBot = state.runsPagesByBot;
          let nextProfilesById = state.profilesById;
          let nextMemoryStaleByBot = state.memoryStaleByBot;
          let nextMemoryConflictByBot = state.memoryConflictByBot;
          let nextMemoryConflictServerLoadedByBot =
            state.memoryConflictServerLoadedByBot;
          let nextRunDetailRetryExhaustedById =
            state.runDetailRetryExhaustedById;
          let nextRunDetailExhaustedFingerprintById =
            state.runDetailExhaustedFingerprintById;

          const reconciledCurrentRunById = new Map<BotRunId, BotRunSummary>();
          for (const summary of reconciled) {
            if (summary.currentRun) {
              reconciledCurrentRunById.set(
                summary.currentRun.id,
                summary.currentRun,
              );
            }
          }
          for (const runId of Object.keys(state.runDetailRetryExhaustedById)) {
            if (!state.runDetailRetryExhaustedById[runId]) continue;
            const recordedFp = state.runDetailExhaustedFingerprintById[runId];
            if (recordedFp === undefined) continue;
            const nextFp = computeRunSummaryFingerprint(
              reconciledCurrentRunById.get(runId),
            );
            if (nextFp !== recordedFp) {
              if (
                nextRunDetailRetryExhaustedById ===
                state.runDetailRetryExhaustedById
              ) {
                nextRunDetailRetryExhaustedById = {
                  ...state.runDetailRetryExhaustedById,
                };
              }
              if (
                nextRunDetailExhaustedFingerprintById ===
                state.runDetailExhaustedFingerprintById
              ) {
                nextRunDetailExhaustedFingerprintById = {
                  ...state.runDetailExhaustedFingerprintById,
                };
              }
              delete nextRunDetailRetryExhaustedById[runId];
              delete nextRunDetailExhaustedFingerprintById[runId];
            }
          }

          for (const summary of reconciled) {
            if (!staleMemBotIds.has(summary.id)) {
              recordMemoryRevApplied(
                summary.id,
                memStartedAt,
                summary.memoryRevision,
              );

              const cachedProfile = nextProfilesById[summary.id];
              if (
                cachedProfile &&
                summary.revision >= cachedProfile.revision &&
                cachedProfile.memoryRevision !== summary.memoryRevision
              ) {
                if (nextProfilesById === state.profilesById) {
                  nextProfilesById = { ...state.profilesById };
                }
                nextProfilesById[summary.id] = {
                  ...cachedProfile,
                  memoryRevision: summary.memoryRevision,
                };
              }

              const cachedMem = state.memoryByBot[summary.id];
              if (cachedMem) {
                const isStale = cachedMem.revision !== summary.memoryRevision;
                if (Boolean(nextMemoryStaleByBot[summary.id]) !== isStale) {
                  if (nextMemoryStaleByBot === state.memoryStaleByBot) {
                    nextMemoryStaleByBot = { ...state.memoryStaleByBot };
                  }
                  nextMemoryStaleByBot[summary.id] = isStale;
                }
                if (isStale) {
                  if (nextMemoryConflictServerLoadedByBot[summary.id]) {
                    if (
                      nextMemoryConflictServerLoadedByBot ===
                      state.memoryConflictServerLoadedByBot
                    ) {
                      nextMemoryConflictServerLoadedByBot = {
                        ...state.memoryConflictServerLoadedByBot,
                      };
                    }
                    nextMemoryConflictServerLoadedByBot[summary.id] = false;
                  }
                  const draft = state.memoryDraftByBot[summary.id];
                  const hasUnsavedDraft =
                    draft !== undefined && draft !== cachedMem.markdown;
                  if (hasUnsavedDraft && !nextMemoryConflictByBot[summary.id]) {
                    if (nextMemoryConflictByBot === state.memoryConflictByBot) {
                      nextMemoryConflictByBot = {
                        ...state.memoryConflictByBot,
                      };
                    }
                    nextMemoryConflictByBot[summary.id] = true;
                  }
                }
              }
            } else {
              const disagreedRev = disagreedConflictBotRevs.get(summary.id);
              if (disagreedRev !== undefined) {
                // Overlapping earlier botList observed a different disk revision
                // while a conflict preview is unlocked: lock Adopt/Overwrite
                // immediately without rolling metadata back, then verify once.
                if (nextMemoryConflictServerLoadedByBot[summary.id]) {
                  if (
                    nextMemoryConflictServerLoadedByBot ===
                    state.memoryConflictServerLoadedByBot
                  ) {
                    nextMemoryConflictServerLoadedByBot = {
                      ...state.memoryConflictServerLoadedByBot,
                    };
                  }
                  nextMemoryConflictServerLoadedByBot[summary.id] = false;
                }
                botsToReverify.set(summary.id, disagreedRev);
              }
            }

            const cur = summary.currentRun;
            if (!cur) continue;
            const existingPage = nextRunsPagesByBot[summary.id];
            if (!existingPage) continue;
            const existingItem = existingPage.items.find(
              (item) => item.id === cur.id,
            );
            if (!existingItem || isRunSummaryFresher(existingItem, cur)) {
              if (nextRunsPagesByBot === state.runsPagesByBot) {
                nextRunsPagesByBot = { ...state.runsPagesByBot };
              }
              nextRunsPagesByBot[summary.id] = {
                ...existingPage,
                items: mergeRunSummaryList(existingPage.items, [cur]),
              };
            }
          }

          return {
            summaries: reconciled,
            profilesById: nextProfilesById,
            memoryStaleByBot: nextMemoryStaleByBot,
            memoryConflictByBot: nextMemoryConflictByBot,
            memoryConflictServerLoadedByBot:
              nextMemoryConflictServerLoadedByBot,
            runsPagesByBot: nextRunsPagesByBot,
            runDetailRetryExhaustedById: nextRunDetailRetryExhaustedById,
            runDetailExhaustedFingerprintById:
              nextRunDetailExhaustedFingerprintById,
            summariesReady: true,
            summariesLoading:
              seq === summariesReqSeq ? false : state.summariesLoading,
            summariesError: null,
          };
        });
        for (const [botId, observedRev] of staleDisagreementRevs) {
          taintInflightMemoryReverification(botId, observedRev);
        }
        for (const [botId, triggeredByRev] of botsToReverify) {
          void reverifyMemoryRevisionOnDisagreement(
            botId,
            epoch,
            triggeredByRev,
          );
        }
        if (!skipDetailSync) {
          void get().syncActiveAndStaleRunDetails();
        }
        return get().summaries;
      })
      .catch((error: unknown) => {
        if (epoch === storeEpoch && seq === summariesReqSeq) {
          set({
            summariesLoading: false,
            summariesError: parseBotError(error),
          });
        }
        throw error;
      })
      .finally(() => {
        if (inflightSummaries?.seq === seq) {
          inflightSummaries = null;
        }
      });

    if (deduplicate) {
      inflightSummaries = {
        includeArchived,
        seq,
        mutationGen: genAtStart,
        promise,
      };
    } else {
      inflightSummaries = null;
    }
    return promise;
  }

  function bumpMutationAndRefreshSummaries() {
    mutationGeneration += 1;
    void fetchSummariesInternal(get().includeArchived, false).catch(
      () => undefined,
    );
  }

  return {
    ...initialStateData(),

    setApi: (nextClient) => {
      clearInternalTracking();
      client = nextClient ?? api;
      set(initialStateData());
    },

    reset: () => {
      clearInternalTracking();
      set(initialStateData());
    },

    loadSummaries: (includeArchived) => {
      const targetInclude = includeArchived ?? get().includeArchived;
      return fetchSummariesInternal(targetInclude, true);
    },

    refreshSummaries: (includeArchived, options) => {
      const targetInclude = includeArchived ?? get().includeArchived;
      return fetchSummariesInternal(
        targetInclude,
        true,
        Boolean(options?.skipDetailSync),
      );
    },

    syncActiveAndStaleRunDetails: async (options) => {
      const epoch = storeEpoch;
      const state = get();
      const targets = collectStaleRunDetailTargets(state, options);

      if (targets.size === 0) return;

      const skipExhausted = options?.skipExhausted !== false;
      const allowSet = options?.runIds ? new Set(options.runIds) : null;
      const excludeSet = options?.excludeRunIds ?? null;

      const promises: Promise<unknown>[] = [];
      for (const [runId, targetRevision] of targets) {
        if (allowSet && !allowSet.has(runId)) continue;
        if (excludeSet?.has(runId)) continue;
        if (
          skipExhausted &&
          isRunDetailExhaustedForCurrentSummary(state, runId)
        ) {
          continue;
        }
        const targetFingerprint = selectRunSummaryFingerprint(state, runId);
        const inflight = inflightSyncDetails.get(runId);
        if (
          inflight &&
          inflight.targetRevision >= targetRevision &&
          inflight.targetFingerprint === targetFingerprint
        ) {
          promises.push(inflight.promise);
          continue;
        }
        const activeDetail = inflightRunDetails.get(runId);
        if (
          activeDetail &&
          activeDetail.targetFingerprint === targetFingerprint
        ) {
          promises.push(activeDetail.promise.catch(() => null));
          continue;
        }
        if (
          state.runLoadingById[runId] &&
          state.runLoadingTargetFingerprintById[runId] === targetFingerprint
        ) {
          continue;
        }
        const fetchPromise = get()
          .loadRunDetail(runId, { background: true, targetFingerprint })
          .catch(() => null)
          .finally(() => {
            if (inflightSyncDetails.get(runId)?.promise === fetchPromise) {
              inflightSyncDetails.delete(runId);
            }
          });
        inflightSyncDetails.set(runId, {
          targetRevision,
          targetFingerprint,
          promise: fetchPromise,
        });
        promises.push(fetchPromise);
      }

      if (promises.length === 0) return;
      await Promise.allSettled(promises);
      if (epoch !== storeEpoch) return;
    },

    setStaleDetailRetryExhausted: (runIds, exhausted, fingerprintsById) => {
      set((state) => {
        let nextExhausted: Record<BotRunId, boolean>;
        let nextFingerprints: Record<BotRunId, string | undefined>;

        if (exhausted === undefined) {
          // Legacy replace mode: set the exact exhausted set and record current fingerprints.
          nextExhausted = {};
          nextFingerprints = {};
          for (const id of runIds) {
            nextExhausted[id] = true;
            nextFingerprints[id] =
              fingerprintsById?.[id] ?? selectRunSummaryFingerprint(state, id);
          }
        } else if (exhausted) {
          if (runIds.length === 0) return {};
          nextExhausted = { ...state.runDetailRetryExhaustedById };
          nextFingerprints = { ...state.runDetailExhaustedFingerprintById };
          for (const id of runIds) {
            nextExhausted[id] = true;
            nextFingerprints[id] =
              fingerprintsById?.[id] ?? selectRunSummaryFingerprint(state, id);
          }
        } else {
          if (runIds.length === 0) return {};
          nextExhausted = { ...state.runDetailRetryExhaustedById };
          nextFingerprints = { ...state.runDetailExhaustedFingerprintById };
          for (const id of runIds) {
            delete nextExhausted[id];
            delete nextFingerprints[id];
          }
        }

        const prevKeys = Object.keys(state.runDetailRetryExhaustedById).filter(
          (id) => state.runDetailRetryExhaustedById[id],
        );
        const nextKeys = Object.keys(nextExhausted).filter(
          (id) => nextExhausted[id],
        );
        const unchanged =
          prevKeys.length === nextKeys.length &&
          prevKeys.every(
            (id) =>
              nextExhausted[id] &&
              state.runDetailExhaustedFingerprintById[id] ===
                nextFingerprints[id],
          );
        if (unchanged) {
          return {};
        }
        return {
          runDetailRetryExhaustedById: nextExhausted,
          runDetailExhaustedFingerprintById: nextFingerprints,
        };
      });
    },

    selectBot: (botId) => {
      set((state) => {
        if (botId === null) {
          return { selectedBotId: null, selectedRunId: null };
        }
        const summary = state.summaries.find((item) => item.id === botId);
        const page = state.runsPagesByBot[botId];
        const currentRunBelongsToBot =
          state.selectedRunId != null &&
          (state.runsById[state.selectedRunId]?.botId === botId ||
            page?.items.some((item) => item.id === state.selectedRunId));
        const nextRunId = currentRunBelongsToBot
          ? state.selectedRunId
          : (summary?.currentRun?.id ?? page?.items[0]?.id ?? null);
        return {
          selectedBotId: botId,
          selectedRunId: nextRunId,
        };
      });
    },

    selectRun: (runId) => {
      set({ selectedRunId: runId });
    },

    loadBotDetail: async (botId) => {
      const epoch = storeEpoch;
      const seq = (profileReqSeq.get(botId) ?? 0) + 1;
      profileReqSeq.set(botId, seq);
      const memStartedAt = ++memoryRevClock;

      set((state) => ({
        profileLoadingById: { ...state.profileLoadingById, [botId]: true },
        profileErrorById: { ...state.profileErrorById, [botId]: null },
      }));

      try {
        const profile = await client.botGet(botId);
        if (epoch !== storeEpoch || profileReqSeq.get(botId) !== seq) {
          return null;
        }
        let reverifyTriggerRev: string | null = null;
        let taintObservedRev: string | null = null;
        set((state) => {
          reverifyTriggerRev = null;
          taintObservedRev = null;
          const existing = state.profilesById[botId];
          const lastMemApplied = memoryRevAppliedAt.get(botId) ?? 0;
          if (existing && profile.revision < existing.revision) {
            const preservedMemRev =
              state.summaries.find((item) => item.id === botId)
                ?.memoryRevision ??
              existing.memoryRevision ??
              state.memoryByBot[botId]?.revision ??
              profile.memoryRevision;
            const hasStaleDisagreement =
              memStartedAt < lastMemApplied &&
              profile.memoryRevision !== preservedMemRev;
            const hasConflictDisagreement =
              hasStaleDisagreement &&
              Boolean(state.memoryConflictServerLoadedByBot[botId]);
            if (hasConflictDisagreement) {
              reverifyTriggerRev = profile.memoryRevision;
            } else if (hasStaleDisagreement) {
              taintObservedRev = profile.memoryRevision;
            }
            return {
              profileLoadingById: {
                ...state.profileLoadingById,
                [botId]: false,
              },
              ...(hasConflictDisagreement
                ? {
                    memoryConflictServerLoadedByBot: {
                      ...state.memoryConflictServerLoadedByBot,
                      [botId]: false,
                    },
                  }
                : {}),
            };
          }

          if (memStartedAt < lastMemApplied) {
            // Causally older than a fresher loadMemory/saveMemory/metadata
            // observation: keep non-memory profile fields and preserve the
            // fresher memoryRevision. If the observed revision disagrees with
            // an open conflict preview, immediately lock Adopt/Overwrite and
            // schedule one bounded lightweight re-verification.
            const preservedMemRev =
              state.summaries.find((item) => item.id === botId)
                ?.memoryRevision ??
              state.profilesById[botId]?.memoryRevision ??
              state.memoryByBot[botId]?.revision ??
              profile.memoryRevision;
            const hasStaleDisagreement =
              profile.memoryRevision !== preservedMemRev;
            const hasConflictDisagreement =
              hasStaleDisagreement &&
              Boolean(state.memoryConflictServerLoadedByBot[botId]);
            if (hasConflictDisagreement) {
              reverifyTriggerRev = profile.memoryRevision;
            } else if (hasStaleDisagreement) {
              taintObservedRev = profile.memoryRevision;
            }
            const nextProfile: BotProfile =
              profile.memoryRevision === preservedMemRev
                ? profile
                : { ...profile, memoryRevision: preservedMemRev };
            return {
              profilesById: { ...state.profilesById, [botId]: nextProfile },
              profileLoadingById: {
                ...state.profileLoadingById,
                [botId]: false,
              },
              profileErrorById: { ...state.profileErrorById, [botId]: null },
              ...(hasConflictDisagreement
                ? {
                    memoryConflictServerLoadedByBot: {
                      ...state.memoryConflictServerLoadedByBot,
                      [botId]: false,
                    },
                  }
                : {}),
            };
          }

          recordMemoryRevApplied(botId, memStartedAt, profile.memoryRevision);

          let nextSummaries = state.summaries;
          const summaryIdx = state.summaries.findIndex(
            (item) => item.id === botId,
          );
          if (
            summaryIdx >= 0 &&
            profile.revision >= state.summaries[summaryIdx].revision &&
            state.summaries[summaryIdx].memoryRevision !==
              profile.memoryRevision
          ) {
            nextSummaries = state.summaries.slice();
            nextSummaries[summaryIdx] = {
              ...state.summaries[summaryIdx],
              memoryRevision: profile.memoryRevision,
            };
          }

          const cachedMem = state.memoryByBot[botId];
          let nextMemoryStaleByBot = state.memoryStaleByBot;
          let nextMemoryConflictByBot = state.memoryConflictByBot;
          let nextMemoryConflictServerLoadedByBot =
            state.memoryConflictServerLoadedByBot;
          if (cachedMem) {
            const isStale = cachedMem.revision !== profile.memoryRevision;
            if (Boolean(state.memoryStaleByBot[botId]) !== isStale) {
              nextMemoryStaleByBot = {
                ...state.memoryStaleByBot,
                [botId]: isStale,
              };
            }
            if (isStale) {
              if (state.memoryConflictServerLoadedByBot[botId]) {
                nextMemoryConflictServerLoadedByBot = {
                  ...state.memoryConflictServerLoadedByBot,
                  [botId]: false,
                };
              }
              const draft = state.memoryDraftByBot[botId];
              const hasUnsavedDraft =
                draft !== undefined && draft !== cachedMem.markdown;
              if (hasUnsavedDraft && !state.memoryConflictByBot[botId]) {
                nextMemoryConflictByBot = {
                  ...state.memoryConflictByBot,
                  [botId]: true,
                };
              }
            }
          }

          return {
            summaries: nextSummaries,
            profilesById: { ...state.profilesById, [botId]: profile },
            profileLoadingById: {
              ...state.profileLoadingById,
              [botId]: false,
            },
            profileErrorById: { ...state.profileErrorById, [botId]: null },
            memoryStaleByBot: nextMemoryStaleByBot,
            memoryConflictByBot: nextMemoryConflictByBot,
            memoryConflictServerLoadedByBot:
              nextMemoryConflictServerLoadedByBot,
          };
        });
        if (reverifyTriggerRev !== null) {
          void reverifyMemoryRevisionOnDisagreement(
            botId,
            epoch,
            reverifyTriggerRev,
          );
        } else if (taintObservedRev !== null) {
          taintInflightMemoryReverification(botId, taintObservedRev);
        }
        return get().profilesById[botId] ?? profile;
      } catch (error) {
        if (epoch === storeEpoch && profileReqSeq.get(botId) === seq) {
          set((state) => ({
            profileLoadingById: {
              ...state.profileLoadingById,
              [botId]: false,
            },
            profileErrorById: {
              ...state.profileErrorById,
              [botId]: parseBotError(error),
            },
          }));
        }
        throw error;
      }
    },

    loadRuns: async (botId, reset = true, limit) => {
      const epoch = storeEpoch;
      const seq = (runsListReqSeq.get(botId) ?? 0) + 1;
      runsListReqSeq.set(botId, seq);

      const prevPage = get().runsPagesByBot[botId];
      const cursor = reset ? null : (prevPage?.nextCursor ?? null);

      set((state) => ({
        runsPagesByBot: {
          ...state.runsPagesByBot,
          [botId]: {
            items: prevPage?.items ?? [],
            nextCursor: prevPage?.nextCursor ?? null,
            hasMore: prevPage?.hasMore ?? false,
            loading: true,
            error: null,
          },
        },
      }));

      try {
        const page = await client.botRunList(botId, cursor, limit ?? null);
        if (epoch !== storeEpoch || runsListReqSeq.get(botId) !== seq) {
          return null;
        }

        let reconciledPageItems = page.items;
        set((state) => {
          const current = state.runsPagesByBot[botId];
          const currentById = new Map<BotRunId, BotRunSummary>();
          for (const item of current?.items ?? []) {
            currentById.set(item.id, item);
          }
          const summaryCurrentRun = state.summaries.find(
            (item) => item.id === botId,
          )?.currentRun;

          reconciledPageItems = page.items.map((incoming) => {
            const existingPageItem = currentById.get(incoming.id);
            let freshest = incoming;
            freshest = pickFresherRunSummary(freshest, existingPageItem);
            freshest = pickFresherRunSummary(
              freshest,
              summaryCurrentRun ?? undefined,
            );
            const cachedRun = state.runsById[incoming.id];
            if (cachedRun) {
              freshest = pickFresherRunSummary(
                freshest,
                buildRunSummaryFromRun(cachedRun),
              );
            }
            freshest = preserveLiveBrokerPending(freshest, summaryCurrentRun);
            freshest = preserveLiveBrokerPending(freshest, existingPageItem);
            return freshest;
          });

          const mergedItems = reset
            ? sortRunSummariesDesc(reconciledPageItems)
            : mergeRunSummaryList(current?.items ?? [], reconciledPageItems);
          const nextPage: BotRunPageState = {
            items: mergedItems,
            nextCursor: page.nextCursor ?? null,
            hasMore: page.hasMore,
            loading: false,
            error: null,
          };

          // Never let a background Bot's response alter selectedRunId while another Bot is selected.
          let nextSelectedRunId = state.selectedRunId;
          if (state.selectedBotId === botId && !state.selectedRunId) {
            nextSelectedRunId = mergedItems[0]?.id ?? null;
          }

          return {
            runsPagesByBot: {
              ...state.runsPagesByBot,
              [botId]: nextPage,
            },
            selectedRunId: nextSelectedRunId,
          };
        });

        return {
          ...page,
          items: reconciledPageItems,
        };
      } catch (error) {
        if (epoch === storeEpoch && runsListReqSeq.get(botId) === seq) {
          set((state) => {
            const current = state.runsPagesByBot[botId];
            return {
              runsPagesByBot: {
                ...state.runsPagesByBot,
                [botId]: {
                  items: current?.items ?? [],
                  nextCursor: current?.nextCursor ?? null,
                  hasMore: current?.hasMore ?? false,
                  loading: false,
                  error: parseBotError(error),
                },
              },
            };
          });
        }
        throw error;
      }
    },

    loadMoreRuns: (botId, limit) => {
      const page = get().runsPagesByBot[botId];
      if (!page?.hasMore || !page.nextCursor || page.loading) {
        return Promise.resolve(null);
      }
      return get().loadRuns(botId, false, limit);
    },

    loadRunDetail: (runId, options) => {
      const evaluateIncomingRunDetail = (
        state: BotsState,
        targetRunId: BotRunId,
        run: BotRun,
        requestSeq: number,
      ) => {
        const cachedRun = state.runsById[targetRunId];
        const botSummary = state.summaries.find(
          (item) => item.id === run.botId,
        );
        const knownSummaries: BotRunSummary[] = [];
        if (botSummary?.currentRun?.id === targetRunId) {
          knownSummaries.push(botSummary.currentRun);
        }
        const summaryFromPage = state.runsPagesByBot[run.botId]?.items.find(
          (item) => item.id === targetRunId,
        );
        if (summaryFromPage) {
          knownSummaries.push(summaryFromPage);
        }
        const maxKnownRevision = knownSummaries.reduce(
          (max, item) => Math.max(max, item.revision),
          -Infinity,
        );
        const latestKnownUpdatedAt = knownSummaries.reduce(
          (max, item) =>
            item.revision === maxKnownRevision
              ? Math.max(max, item.updatedAt)
              : max,
          -Infinity,
        );
        const authoritativeSummaries = knownSummaries.filter(
          (item) =>
            item.revision === maxKnownRevision &&
            item.updatedAt === latestKnownUpdatedAt,
        );
        const exitedCurrentRun = Boolean(
          botSummary &&
            (botSummary.currentRun
              ? botSummary.currentRun.id !== targetRunId &&
                (Boolean(cachedRun) ||
                  isBotRunActiveStatus(botSummary.currentRun.status) ||
                  botSummary.currentRun.createdAt > run.createdAt)
              : Boolean(cachedRun && isBotRunActiveStatus(cachedRun.status))),
        );
        const incomingSummary = buildRunSummaryFromRun(run);
        const fresherThanCache =
          !cachedRun ||
          run.revision > cachedRun.revision ||
          (run.revision === cachedRun.revision &&
            isRunSummaryFresher(
              buildRunSummaryFromRun(cachedRun),
              incomingSummary,
            ));
        const stopConfirmedNonActive =
          state.stopConfirmedNonActiveStatusByRunId[targetRunId] !== undefined;
        const preStopInvalidated =
          requestSeq <= (stopInvalidatedDetailSeq.get(targetRunId) ?? 0);
        const satisfiesSummary =
          (!exitedCurrentRun || !isBotRunActiveStatus(run.status)) &&
          ((!stopConfirmedNonActive && !preStopInvalidated) ||
            !isBotRunActiveStatus(run.status)) &&
          authoritativeSummaries.every(
            (summary) =>
              run.revision > summary.revision ||
              (run.revision === summary.revision &&
                !isPersistedRunSummaryBehind(incomingSummary, summary)),
          );
        return {
          authoritativeSummaries,
          fresherThanCache,
          satisfiesSummary,
        };
      };

      const runFetch = (
        fetchRunId: BotRunId,
        fetchOptions:
          | {
              background?: boolean;
              targetFingerprint?: string;
              staleReprobeDepth?: number;
            }
          | undefined,
      ): Promise<BotRun | null> => {
        const epoch = storeEpoch;
        const isBackground = Boolean(fetchOptions?.background);
        const reprobeDepth = fetchOptions?.staleReprobeDepth ?? 0;
        const targetFingerprint =
          fetchOptions?.targetFingerprint ??
          selectRunSummaryFingerprint(get(), fetchRunId);

        if (isBackground && reprobeDepth === 0) {
          const existingInflight = inflightRunDetails.get(fetchRunId);
          if (
            existingInflight &&
            existingInflight.seq >
              (stopInvalidatedDetailSeq.get(fetchRunId) ?? 0) &&
            existingInflight.targetFingerprint === targetFingerprint &&
            backgroundRunDetailPromises.has(existingInflight.promise)
          ) {
            return existingInflight.promise;
          }
        }

        const seq = (runDetailReqSeq.get(fetchRunId) ?? 0) + 1;
        runDetailReqSeq.set(fetchRunId, seq);
        if (!isBackground) {
          inflightSyncDetails.delete(fetchRunId);
        }

        set((state) => {
          if (isBackground) {
            return {
              runLoadingById: { ...state.runLoadingById, [fetchRunId]: true },
              runLoadingTargetFingerprintById: {
                ...state.runLoadingTargetFingerprintById,
                [fetchRunId]: targetFingerprint,
              },
            };
          }
          let nextExhausted = state.runDetailRetryExhaustedById;
          let nextExhaustedFp = state.runDetailExhaustedFingerprintById;
          if (
            nextExhausted[fetchRunId] ||
            nextExhaustedFp[fetchRunId] !== undefined
          ) {
            const { [fetchRunId]: _cleared, ...rest } = nextExhausted;
            const { [fetchRunId]: _clearedFp, ...restFp } = nextExhaustedFp;
            nextExhausted = rest;
            nextExhaustedFp = restFp;
          }
          let nextStaleRejectedFp = state.runDetailStaleRejectedFingerprintById;
          if (nextStaleRejectedFp[fetchRunId] !== undefined) {
            const {
              [fetchRunId]: _clearedStaleRejected,
              ...restStaleRejected
            } = nextStaleRejectedFp;
            nextStaleRejectedFp = restStaleRejected;
          }
          return {
            runLoadingById: { ...state.runLoadingById, [fetchRunId]: true },
            runLoadingTargetFingerprintById: {
              ...state.runLoadingTargetFingerprintById,
              [fetchRunId]: targetFingerprint,
            },
            runErrorById: { ...state.runErrorById, [fetchRunId]: null },
            runDetailRetryExhaustedById: nextExhausted,
            runDetailExhaustedFingerprintById: nextExhaustedFp,
            runDetailStaleRejectedFingerprintById: nextStaleRejectedFp,
            manualDetailRefreshSeq: state.manualDetailRefreshSeq + 1,
            manualDetailRefreshRunId: fetchRunId,
          };
        });

        let settled = false;
        const promise = (async (): Promise<BotRun | null> => {
          try {
            const run = await client.botRunGet(fetchRunId);
            if (epoch !== storeEpoch) {
              return null;
            }
            const { fresherThanCache, satisfiesSummary } =
              evaluateIncomingRunDetail(get(), fetchRunId, run, seq);

            if (runDetailReqSeq.get(fetchRunId) !== seq) {
              // Monotonic snapshot convergence: if a superseded fetch already
              // carries a strictly fresher revision that satisfies the freshest
              // known authoritative summary across BOTH `summaries[].currentRun`
              // and `runsPagesByBot` (e.g. a post-stop manual open superseded by
              // a hanging follow-up auto sync), converge immediately and cancel
              // the redundant in-flight request. Obsolete snapshots lagging behind
              // any known summary source remain strictly dropped.
              if (fresherThanCache && satisfiesSummary) {
                applyRunSnapshot(run, false, {
                  invalidateInflightDetail: true,
                });
                return get().runsById[fetchRunId] ?? run;
              }
              return null;
            }

            if (!satisfiesSummary) {
              // Active (un-superseded) response lags behind a fresher known
              // summary across `summaries[].currentRun` or `runsPagesByBot`.
              // Never regress `runsById` / `summaries`. Trigger at most one
              // immediate inline backfill when not already rejected for this
              // authoritative fingerprint (without flashing loading=false); once
              // exhausted, record the stale-rejected fingerprint so mounted UI
              // effects hand off cleanly to bounded backoff or manual retry.
              const stateAtReject = get();
              const rejectedFp = selectAuthoritativeRunFingerprint(
                stateAtReject,
                fetchRunId,
              );
              const shouldReprobe =
                reprobeDepth < 1 &&
                epoch === storeEpoch &&
                runDetailReqSeq.get(fetchRunId) === seq &&
                stateAtReject.runDetailStaleRejectedFingerprintById[
                  fetchRunId
                ] !== rejectedFp;

              if (inflightRunDetails.get(fetchRunId)?.seq === seq) {
                inflightRunDetails.delete(fetchRunId);
              }
              inflightSyncDetails.delete(fetchRunId);

              if (shouldReprobe) {
                const reprobeTargetFp = selectRunSummaryFingerprint(
                  stateAtReject,
                  fetchRunId,
                );
                void runFetch(fetchRunId, {
                  background: true,
                  targetFingerprint: reprobeTargetFp,
                  staleReprobeDepth: reprobeDepth + 1,
                }).catch(() => undefined);
                return null;
              }

              set((state) => {
                const { [fetchRunId]: _clearedLoadingFp, ...restLoadingFp } =
                  state.runLoadingTargetFingerprintById;
                return {
                  runLoadingById: {
                    ...state.runLoadingById,
                    [fetchRunId]: false,
                  },
                  runLoadingTargetFingerprintById: restLoadingFp,
                  runDetailStaleRejectedFingerprintById: {
                    ...state.runDetailStaleRejectedFingerprintById,
                    [fetchRunId]: rejectedFp,
                  },
                };
              });
              return null;
            }

            applyRunSnapshot(run, false, { invalidateInflightDetail: false });
            if (
              epoch === storeEpoch &&
              runDetailReqSeq.get(fetchRunId) === seq
            ) {
              set((state) => {
                let nextExhausted = state.runDetailRetryExhaustedById;
                let nextExhaustedFp = state.runDetailExhaustedFingerprintById;
                if (
                  nextExhausted[fetchRunId] ||
                  nextExhaustedFp[fetchRunId] !== undefined
                ) {
                  const { [fetchRunId]: _cleared, ...rest } = nextExhausted;
                  const { [fetchRunId]: _clearedFp, ...restFp } =
                    nextExhaustedFp;
                  nextExhausted = rest;
                  nextExhaustedFp = restFp;
                }
                let nextStaleRejectedFp =
                  state.runDetailStaleRejectedFingerprintById;
                if (nextStaleRejectedFp[fetchRunId] !== undefined) {
                  const {
                    [fetchRunId]: _clearedStaleRejected,
                    ...restStaleRejected
                  } = nextStaleRejectedFp;
                  nextStaleRejectedFp = restStaleRejected;
                }
                const { [fetchRunId]: _clearedLoadingFp, ...restLoadingFp } =
                  state.runLoadingTargetFingerprintById;
                return {
                  runLoadingById: {
                    ...state.runLoadingById,
                    [fetchRunId]: false,
                  },
                  runLoadingTargetFingerprintById: restLoadingFp,
                  runErrorById: { ...state.runErrorById, [fetchRunId]: null },
                  runDetailRetryExhaustedById: nextExhausted,
                  runDetailExhaustedFingerprintById: nextExhaustedFp,
                  runDetailStaleRejectedFingerprintById: nextStaleRejectedFp,
                };
              });
            }
            return get().runsById[fetchRunId] ?? run;
          } catch (error) {
            if (
              epoch === storeEpoch &&
              runDetailReqSeq.get(fetchRunId) === seq &&
              seq > (stopInvalidatedDetailSeq.get(fetchRunId) ?? 0)
            ) {
              set((state) => {
                const { [fetchRunId]: _clearedLoadingFp, ...restLoadingFp } =
                  state.runLoadingTargetFingerprintById;
                return {
                  runLoadingById: {
                    ...state.runLoadingById,
                    [fetchRunId]: false,
                  },
                  runLoadingTargetFingerprintById: restLoadingFp,
                  runErrorById: {
                    ...state.runErrorById,
                    [fetchRunId]: parseBotError(error),
                  },
                };
              });
            }
            throw error;
          } finally {
            settled = true;
            if (inflightRunDetails.get(fetchRunId)?.seq === seq) {
              inflightRunDetails.delete(fetchRunId);
            }
          }
        })();

        if (isBackground) {
          backgroundRunDetailPromises.add(promise);
        }
        if (
          !settled &&
          epoch === storeEpoch &&
          runDetailReqSeq.get(fetchRunId) === seq
        ) {
          inflightRunDetails.set(fetchRunId, {
            seq,
            targetFingerprint,
            promise,
          });
        }
        return promise;
      };

      return runFetch(runId, options);
    },

    saveBot: async (input) => {
      const lockKey = input.id ?? "__new__";
      const epoch = storeEpoch;
      set((state) => ({
        savingBotIds: { ...state.savingBotIds, [lockKey]: true },
      }));
      try {
        const saved = await client.botSave(input);
        if (epoch !== storeEpoch) return saved;
        set((state) => ({
          profilesById: { ...state.profilesById, [saved.id]: saved },
          profileErrorById: { ...state.profileErrorById, [saved.id]: null },
        }));
        bumpMutationAndRefreshSummaries();
        if (!saved.enabled && input.id) {
          const activeLoadedRuns = Object.values(get().runsById).filter(
            (run): run is BotRun =>
              run !== undefined &&
              run.botId === saved.id &&
              isBotRunActiveStatus(run.status),
          );
          void Promise.allSettled([
            ...activeLoadedRuns.map((run) => get().loadRunDetail(run.id)),
            get().loadRuns(saved.id, true),
          ]);
        }
        return saved;
      } finally {
        if (epoch === storeEpoch) {
          set((state) => {
            const { [lockKey]: _done, ...rest } = state.savingBotIds;
            return { savingBotIds: rest };
          });
        }
      }
    },

    loadMemory: async (botId, options) => {
      const epoch = storeEpoch;
      const seq = (memoryReqSeq.get(botId) ?? 0) + 1;
      memoryReqSeq.set(botId, seq);
      const memStartedAt = ++memoryRevClock;
      const stateAtStart = get();
      const revAtStart =
        stateAtStart.summaries.find((item) => item.id === botId)
          ?.memoryRevision ??
        stateAtStart.profilesById[botId]?.memoryRevision ??
        stateAtStart.memoryByBot[botId]?.revision;

      set((state) => ({
        memoryLoadingByBot: { ...state.memoryLoadingByBot, [botId]: true },
        memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
      }));

      try {
        const memory = await client.botMemoryGet(botId);
        if (epoch !== storeEpoch || memoryReqSeq.get(botId) !== seq) {
          return null;
        }

        let draftMutated = false;
        let discardedStale = false;
        set((state) => {
          const prevMemory = state.memoryByBot[botId];
          const lastApplied = memoryRevAppliedAt.get(botId) ?? 0;
          const currentSummaryRev =
            state.summaries.find((item) => item.id === botId)?.memoryRevision ??
            state.profilesById[botId]?.memoryRevision;
          const summaryChangedDuringLoad =
            currentSummaryRev !== undefined && currentSummaryRev !== revAtStart;
          const isStaleBehindSummary =
            currentSummaryRev !== undefined &&
            memory.revision !== currentSummaryRev &&
            (memStartedAt < lastApplied || summaryChangedDuringLoad);

          if (isStaleBehindSummary) {
            // A causally newer or overlapping metadata observation
            // (botList/botGet) landed a different revision while this read was
            // in flight. Do not roll summaries/profile backward, do not consume
            // pending excerpts, and keep Adopt/Overwrite locked until a fresh
            // load confirms disk.
            discardedStale = true;
            const existingDraft = state.memoryDraftByBot[botId];
            const hasUnsavedDraft =
              existingDraft !== undefined &&
              prevMemory !== undefined &&
              existingDraft !== prevMemory.markdown;
            return {
              memoryLoadingByBot: {
                ...state.memoryLoadingByBot,
                [botId]: false,
              },
              memoryStaleByBot: {
                ...state.memoryStaleByBot,
                [botId]: true,
              },
              memoryConflictByBot: {
                ...state.memoryConflictByBot,
                [botId]:
                  Boolean(state.memoryConflictByBot[botId]) || hasUnsavedDraft,
              },
              memoryConflictServerLoadedByBot: {
                ...state.memoryConflictServerLoadedByBot,
                [botId]: false,
              },
            };
          }

          recordMemoryRevApplied(
            botId,
            Math.max(lastApplied, memStartedAt),
            memory.revision,
          );

          const pendingSnippet = pendingMemoryExcerpts.get(botId);
          if (pendingSnippet) {
            pendingMemoryExcerpts.delete(botId);
          }

          const prevBaseRevision =
            state.memoryBaseRevisionByBot[botId] ?? prevMemory?.revision;
          const existingDraft = state.memoryDraftByBot[botId];
          const wasConflicted = Boolean(state.memoryConflictByBot[botId]);
          const hasUnsavedDraft =
            existingDraft !== undefined &&
            (prevMemory !== undefined
              ? existingDraft !== prevMemory.markdown
              : existingDraft.length > 0 && existingDraft !== memory.markdown);
          const externalChanged =
            prevMemory !== undefined && prevMemory.revision !== memory.revision;
          const baseRevMismatch =
            prevBaseRevision !== undefined &&
            prevBaseRevision !== memory.revision;
          const baselessDiskConflict =
            prevMemory === undefined &&
            existingDraft !== undefined &&
            existingDraft.length > 0 &&
            memory.markdown.length > 0 &&
            existingDraft !== memory.markdown;

          let nextDraft: string;
          let nextConflict = false;
          let nextConflictServerLoaded = false;
          let nextBaseRevision = memory.revision;
          let fromResult = Boolean(state.memoryDraftFromResultByBot[botId]);

          if (options?.preserveDraft === false) {
            if (pendingSnippet) {
              nextDraft = appendMemoryExcerpt(memory.markdown, pendingSnippet);
              fromResult = true;
            } else {
              nextDraft = memory.markdown;
              fromResult = false;
            }
            if (
              pendingSnippet !== undefined ||
              (existingDraft !== undefined && nextDraft !== existingDraft)
            ) {
              draftMutated = true;
            }
            nextConflict = false;
            nextConflictServerLoaded = false;
            nextBaseRevision = memory.revision;
          } else if (
            existingDraft !== undefined &&
            (hasUnsavedDraft || wasConflicted)
          ) {
            // Strictly preserve unsaved, conflicted, or baseless user drafts and keep
            // the original base revision so ordinary saves cannot silently overwrite disk.
            nextDraft = pendingSnippet
              ? appendMemoryExcerpt(existingDraft, pendingSnippet)
              : existingDraft;
            if (pendingSnippet) {
              fromResult = true;
              draftMutated = true;
            }
            nextConflict =
              wasConflicted ||
              externalChanged ||
              baseRevMismatch ||
              baselessDiskConflict;
            nextConflictServerLoaded = nextConflict;
            nextBaseRevision = nextConflict
              ? (prevBaseRevision ?? memory.revision)
              : memory.revision;
          } else if (pendingSnippet) {
            nextDraft = appendMemoryExcerpt(memory.markdown, pendingSnippet);
            fromResult = true;
            draftMutated = true;
            nextConflict = false;
            nextConflictServerLoaded = false;
            nextBaseRevision = memory.revision;
          } else {
            nextDraft = memory.markdown;
            fromResult = false;
            nextConflict = false;
            nextConflictServerLoaded = false;
            nextBaseRevision = memory.revision;
          }

          const cachedProfile = state.profilesById[botId];
          const summaryIdx = state.summaries.findIndex(
            (item) => item.id === botId,
          );
          let nextSummaries = state.summaries;
          if (
            summaryIdx >= 0 &&
            state.summaries[summaryIdx].memoryRevision !== memory.revision
          ) {
            nextSummaries = state.summaries.slice();
            nextSummaries[summaryIdx] = {
              ...state.summaries[summaryIdx],
              memoryRevision: memory.revision,
            };
          }

          return {
            summaries: nextSummaries,
            memoryByBot: { ...state.memoryByBot, [botId]: memory },
            memoryLoadingByBot: {
              ...state.memoryLoadingByBot,
              [botId]: false,
            },
            memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
            memoryDraftByBot: { ...state.memoryDraftByBot, [botId]: nextDraft },
            memoryBaseRevisionByBot: {
              ...state.memoryBaseRevisionByBot,
              [botId]: nextBaseRevision,
            },
            memoryConflictByBot: {
              ...state.memoryConflictByBot,
              [botId]: nextConflict,
            },
            memoryConflictServerLoadedByBot: {
              ...state.memoryConflictServerLoadedByBot,
              [botId]: nextConflictServerLoaded,
            },
            memoryStaleByBot: {
              ...state.memoryStaleByBot,
              [botId]: false,
            },
            memoryDraftFromResultByBot: {
              ...state.memoryDraftFromResultByBot,
              [botId]: fromResult,
            },
            ...(cachedProfile
              ? {
                  profilesById: {
                    ...state.profilesById,
                    [botId]: {
                      ...cachedProfile,
                      memoryRevision: memory.revision,
                    },
                  },
                }
              : {}),
          };
        });
        if (discardedStale) {
          return null;
        }
        if (draftMutated) {
          bumpMemoryDraftVersion(botId);
        }
        return memory;
      } catch (error) {
        if (epoch === storeEpoch && memoryReqSeq.get(botId) === seq) {
          set((state) => {
            const shouldInvalidateConflictPreview = Boolean(
              state.memoryConflictByBot[botId] ||
                state.memoryConflictServerLoadedByBot[botId] ||
                inflightMemoryReverifications.has(botId),
            );
            if (shouldInvalidateConflictPreview) {
              // Advance the unified memory clock past any earlier in-flight
              // re-verification or follow-up confirmation so stale metadata
              // cannot re-unlock an outdated conflict preview after reload fails.
              recordMemoryRevApplied(botId, ++memoryRevClock);
              const activeReverify = inflightMemoryReverifications.get(botId);
              if (activeReverify) {
                activeReverify.taintedByNewDisagreement = true;
              }
            }
            return {
              memoryLoadingByBot: {
                ...state.memoryLoadingByBot,
                [botId]: false,
              },
              memoryErrorByBot: {
                ...state.memoryErrorByBot,
                [botId]: parseBotError(error),
              },
              ...(shouldInvalidateConflictPreview
                ? {
                    memoryConflictServerLoadedByBot: {
                      ...state.memoryConflictServerLoadedByBot,
                      [botId]: false,
                    },
                    ...(state.memoryByBot[botId]
                      ? {
                          memoryStaleByBot: {
                            ...state.memoryStaleByBot,
                            [botId]: true,
                          },
                        }
                      : {}),
                  }
                : {}),
            };
          });
        }
        throw error;
      }
    },

    setMemoryDraft: (botId, markdown) => {
      bumpMemoryDraftVersion(botId);
      const activeClear = activeClearSessions.get(botId);
      if (activeClear) {
        activeClear.manuallyEdited = true;
      }
      set((state) => {
        const cachedMemory = state.memoryByBot[botId];
        const clearFromResult =
          Boolean(state.memoryDraftFromResultByBot[botId]) &&
          cachedMemory !== undefined &&
          markdown === cachedMemory.markdown &&
          !state.memoryConflictByBot[botId] &&
          !pendingMemoryExcerpts.has(botId);
        return {
          memoryDraftByBot: { ...state.memoryDraftByBot, [botId]: markdown },
          ...(clearFromResult
            ? {
                memoryDraftFromResultByBot: {
                  ...state.memoryDraftFromResultByBot,
                  [botId]: false,
                },
              }
            : {}),
          ...(state.memoryBaseRevisionByBot[botId] === undefined && cachedMemory
            ? {
                memoryBaseRevisionByBot: {
                  ...state.memoryBaseRevisionByBot,
                  [botId]: cachedMemory.revision,
                },
              }
            : {}),
        };
      });
    },

    discardMemoryDraft: (botId) => {
      pendingMemoryExcerpts.delete(botId);
      bumpMemoryDraftVersion(botId);
      const activeClear = activeClearSessions.get(botId);
      if (activeClear) {
        activeClear.appendedExcerpts = "";
        activeClear.manuallyEdited = false;
      }
      set((state) => {
        const latestMemory = state.memoryByBot[botId];
        return {
          memoryDraftByBot: {
            ...state.memoryDraftByBot,
            [botId]: latestMemory?.markdown ?? "",
          },
          memoryBaseRevisionByBot: {
            ...state.memoryBaseRevisionByBot,
            ...(latestMemory ? { [botId]: latestMemory.revision } : {}),
          },
          memoryConflictByBot: { ...state.memoryConflictByBot, [botId]: false },
          memoryConflictServerLoadedByBot: {
            ...state.memoryConflictServerLoadedByBot,
            [botId]: false,
          },
          memoryStaleByBot: { ...state.memoryStaleByBot, [botId]: false },
          memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
          memoryDraftFromResultByBot: {
            ...state.memoryDraftFromResultByBot,
            [botId]: false,
          },
        };
      });
    },

    appendToMemoryDraft: (botId, excerpt) => {
      const trimmed = excerpt.trim();
      if (!trimmed) return;
      bumpMemoryDraftVersion(botId);
      const activeClear = activeClearSessions.get(botId);
      if (activeClear) {
        activeClear.appendedExcerpts = activeClear.appendedExcerpts
          ? appendMemoryExcerpt(activeClear.appendedExcerpts, trimmed)
          : trimmed;
      }
      const state = get();
      const loaded = state.memoryByBot[botId];
      if (!loaded) {
        // Defer combining until the Memory tab actually calls loadMemory(botId).
        const prev = pendingMemoryExcerpts.get(botId);
        pendingMemoryExcerpts.set(
          botId,
          prev ? appendMemoryExcerpt(prev, trimmed) : trimmed,
        );
        set((curr) => ({
          memoryDraftFromResultByBot: {
            ...curr.memoryDraftFromResultByBot,
            [botId]: true,
          },
        }));
        return;
      }
      set((curr) => {
        const base = curr.memoryDraftByBot[botId] ?? loaded.markdown;
        return {
          memoryDraftByBot: {
            ...curr.memoryDraftByBot,
            [botId]: appendMemoryExcerpt(base, trimmed),
          },
          ...(curr.memoryBaseRevisionByBot[botId] === undefined
            ? {
                memoryBaseRevisionByBot: {
                  ...curr.memoryBaseRevisionByBot,
                  [botId]: loaded.revision,
                },
              }
            : {}),
          memoryDraftFromResultByBot: {
            ...curr.memoryDraftFromResultByBot,
            [botId]: true,
          },
        };
      });
    },

    saveMemory: async (botId, markdown, expectedRevision, options) => {
      const epoch = storeEpoch;
      const stateBefore = get();
      const cachedMemory = stateBefore.memoryByBot[botId];
      const baseRevision = stateBefore.memoryBaseRevisionByBot[botId];
      const hasActiveConflict =
        Boolean(stateBefore.memoryConflictByBot[botId]) ||
        (baseRevision !== undefined &&
          cachedMemory !== undefined &&
          baseRevision !== cachedMemory.revision);
      const allowOverwriteConflict = options?.allowOverwriteConflict === true;
      const conflictServerLoaded = Boolean(
        stateBefore.memoryConflictServerLoadedByBot[botId],
      );
      const draftVersionAtSubmit = memoryDraftVersion.get(botId) ?? 0;
      const draftAtSubmit = stateBefore.memoryDraftByBot[botId];
      const pendingAtSubmit = pendingMemoryExcerpts.get(botId);
      const isClear =
        options?.clear === true ||
        (markdown === "" &&
          draftAtSubmit !== undefined &&
          draftAtSubmit !== "");

      if (hasActiveConflict) {
        if (!allowOverwriteConflict) {
          memoryReqSeq.set(botId, (memoryReqSeq.get(botId) ?? 0) + 1);
          recordMemoryRevApplied(botId, ++memoryRevClock);
          const conflictError = parseBotError({
            code: "conflict",
            message:
              "[memoryConflict] External memory conflict must be resolved explicitly before saving",
          });
          set((state) => ({
            memoryLoadingByBot: { ...state.memoryLoadingByBot, [botId]: false },
            memorySavingByBot: { ...state.memorySavingByBot, [botId]: false },
            memoryErrorByBot: {
              ...state.memoryErrorByBot,
              [botId]: conflictError,
            },
            memoryConflictByBot: {
              ...state.memoryConflictByBot,
              [botId]: true,
            },
          }));
          throw conflictError;
        }
        if (
          !conflictServerLoaded ||
          !cachedMemory ||
          stateBefore.memoryStaleByBot[botId]
        ) {
          memoryReqSeq.set(botId, (memoryReqSeq.get(botId) ?? 0) + 1);
          recordMemoryRevApplied(botId, ++memoryRevClock);
          const previewRequiredError = parseBotError({
            code: "conflict",
            message:
              "[memoryConflict] Load and review the latest memory version before overwriting",
          });
          set((state) => ({
            memoryLoadingByBot: { ...state.memoryLoadingByBot, [botId]: false },
            memorySavingByBot: { ...state.memorySavingByBot, [botId]: false },
            memoryErrorByBot: {
              ...state.memoryErrorByBot,
              [botId]: previewRequiredError,
            },
            memoryConflictByBot: {
              ...state.memoryConflictByBot,
              [botId]: true,
            },
          }));
          throw previewRequiredError;
        }
      }

      const rev = hasActiveConflict
        ? (expectedRevision ??
          cachedMemory?.revision ??
          BOT_EMPTY_MEMORY_REVISION)
        : (expectedRevision ??
          baseRevision ??
          cachedMemory?.revision ??
          stateBefore.profilesById[botId]?.memoryRevision ??
          stateBefore.summaries.find((item) => item.id === botId)
            ?.memoryRevision ??
          BOT_EMPTY_MEMORY_REVISION);

      let clearSaveToken: number | null = null;
      if (isClear) {
        clearSaveToken = ++memoryClearSaveTokenSeq;
        activeClearSessions.set(botId, {
          saveToken: clearSaveToken,
          appendedExcerpts: "",
          manuallyEdited: false,
        });
      }

      set((state) => ({
        memorySavingByBot: { ...state.memorySavingByBot, [botId]: true },
        memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
      }));

      try {
        const saved = await client.botMemorySave({
          botId,
          markdown,
          expectedRevision: rev,
        });
        if (epoch !== storeEpoch) return saved;

        let clearSession: {
          saveToken: number;
          appendedExcerpts: string;
          manuallyEdited: boolean;
        } | null = null;
        if (clearSaveToken !== null) {
          const activeClear = activeClearSessions.get(botId);
          if (activeClear?.saveToken === clearSaveToken) {
            clearSession = activeClear;
            activeClearSessions.delete(botId);
          }
        }

        // Invalidate any stale in-flight loadMemory started before this save
        // completed so it cannot later roll memoryByBot backward to an older
        // revision (and clear memoryLoadingByBot below so it never gets stuck).
        memoryReqSeq.set(botId, (memoryReqSeq.get(botId) ?? 0) + 1);
        recordMemoryRevApplied(botId, ++memoryRevClock, saved.revision);

        const pendingNow = pendingMemoryExcerpts.get(botId);
        let deferredExcerptDuringSave: string | undefined;
        if (pendingNow !== undefined) {
          if (pendingNow === pendingAtSubmit) {
            pendingMemoryExcerpts.delete(botId);
          } else if (pendingAtSubmit === undefined) {
            deferredExcerptDuringSave = pendingNow;
            pendingMemoryExcerpts.delete(botId);
          } else if (pendingNow.startsWith(`${pendingAtSubmit}\n\n`)) {
            deferredExcerptDuringSave = pendingNow.slice(
              pendingAtSubmit.length + 2,
            );
            pendingMemoryExcerpts.delete(botId);
          } else if (isClear && clearSession && !clearSession.manuallyEdited) {
            pendingMemoryExcerpts.delete(botId);
          }
        }

        const draftChangedDuringSave =
          (memoryDraftVersion.get(botId) ?? 0) !== draftVersionAtSubmit;

        set((state) => {
          const currentDraft = state.memoryDraftByBot[botId];
          const hasNewerDraft =
            draftChangedDuringSave ||
            deferredExcerptDuringSave !== undefined ||
            (currentDraft !== undefined &&
              draftAtSubmit !== undefined &&
              currentDraft !== draftAtSubmit);
          let nextDraft: string;
          let nextFromResult: boolean;
          if (isClear && clearSession && !clearSession.manuallyEdited) {
            // Isolate excerpts appended during an in-flight Clear Memory onto
            // the cleared disk baseline ("") so cleared pre-clear text never
            // reappears in the editor after the clear succeeds.
            const postClearExcerpts =
              clearSession.appendedExcerpts || deferredExcerptDuringSave;
            if (postClearExcerpts) {
              nextDraft = appendMemoryExcerpt(
                saved.markdown,
                postClearExcerpts,
              );
              nextFromResult = true;
            } else {
              nextDraft = saved.markdown;
              nextFromResult = false;
            }
          } else if (hasNewerDraft) {
            const baseDraft = currentDraft ?? saved.markdown;
            nextDraft = deferredExcerptDuringSave
              ? appendMemoryExcerpt(baseDraft, deferredExcerptDuringSave)
              : baseDraft;
            nextFromResult =
              deferredExcerptDuringSave !== undefined ||
              Boolean(state.memoryDraftFromResultByBot[botId]);
          } else {
            nextDraft = saved.markdown;
            nextFromResult = false;
          }

          const cachedProfile = state.profilesById[botId];
          const summaryIdx = state.summaries.findIndex(
            (item) => item.id === botId,
          );
          let nextSummaries = state.summaries;
          if (
            summaryIdx >= 0 &&
            state.summaries[summaryIdx].memoryRevision !== saved.revision
          ) {
            nextSummaries = state.summaries.slice();
            nextSummaries[summaryIdx] = {
              ...state.summaries[summaryIdx],
              memoryRevision: saved.revision,
            };
          }
          return {
            summaries: nextSummaries,
            memoryByBot: { ...state.memoryByBot, [botId]: saved },
            memoryLoadingByBot: {
              ...state.memoryLoadingByBot,
              [botId]: false,
            },
            memoryDraftByBot: {
              ...state.memoryDraftByBot,
              [botId]: nextDraft,
            },
            memoryBaseRevisionByBot: {
              ...state.memoryBaseRevisionByBot,
              [botId]: saved.revision,
            },
            memorySavingByBot: { ...state.memorySavingByBot, [botId]: false },
            memoryConflictByBot: {
              ...state.memoryConflictByBot,
              [botId]: false,
            },
            memoryConflictServerLoadedByBot: {
              ...state.memoryConflictServerLoadedByBot,
              [botId]: false,
            },
            memoryStaleByBot: {
              ...state.memoryStaleByBot,
              [botId]: false,
            },
            memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
            memoryDraftFromResultByBot: {
              ...state.memoryDraftFromResultByBot,
              [botId]: nextFromResult,
            },
            ...(cachedProfile
              ? {
                  profilesById: {
                    ...state.profilesById,
                    [botId]: {
                      ...cachedProfile,
                      memoryRevision: saved.revision,
                    },
                  },
                }
              : {}),
          };
        });
        bumpMutationAndRefreshSummaries();
        return saved;
      } catch (error) {
        if (epoch === storeEpoch) {
          if (clearSaveToken !== null) {
            const activeClear = activeClearSessions.get(botId);
            if (activeClear?.saveToken === clearSaveToken) {
              activeClearSessions.delete(botId);
            }
          }

          // Invalidate any earlier in-flight loadMemory started before this
          // save failed/conflicted so a stale pre-failure snapshot cannot clear
          // the save error or falsely mark an old revision as the latest
          // conflict preview (and reset memoryLoadingByBot below).
          memoryReqSeq.set(botId, (memoryReqSeq.get(botId) ?? 0) + 1);

          const parsed = parseBotError(error);
          const isMemoryConflict = parsed.reasonCode === "memoryConflict";
          if (isMemoryConflict) {
            recordMemoryRevApplied(botId, ++memoryRevClock);
          }
          const draftChangedDuringSave =
            (memoryDraftVersion.get(botId) ?? 0) !== draftVersionAtSubmit;
          set((state) => {
            const currentDraft = state.memoryDraftByBot[botId];
            const hasNewerDraft =
              draftChangedDuringSave ||
              (currentDraft !== undefined &&
                draftAtSubmit !== undefined &&
                currentDraft !== draftAtSubmit);
            // Strictly preserve the user's draft on conflict or error:
            // never wipe an existing draft with a clear payload ("") and never
            // clobber a newer draft/excerpt that arrived while saving.
            const nextDraft =
              !isClear && !hasNewerDraft ? markdown : currentDraft;
            return {
              memoryLoadingByBot: {
                ...state.memoryLoadingByBot,
                [botId]: false,
              },
              memorySavingByBot: { ...state.memorySavingByBot, [botId]: false },
              memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: parsed },
              ...(nextDraft !== undefined
                ? {
                    memoryDraftByBot: {
                      ...state.memoryDraftByBot,
                      [botId]: nextDraft,
                    },
                  }
                : {}),
              memoryConflictByBot: {
                ...state.memoryConflictByBot,
                [botId]:
                  isMemoryConflict || Boolean(state.memoryConflictByBot[botId]),
              },
              memoryConflictServerLoadedByBot: {
                ...state.memoryConflictServerLoadedByBot,
                [botId]: isMemoryConflict
                  ? false
                  : Boolean(state.memoryConflictServerLoadedByBot[botId]),
              },
            };
          });
        }
        throw error;
      }
    },

    setDraft: (botId, patch) => {
      set((state) => {
        const current = state.draftsByBot[botId] ?? EMPTY_COMPOSER_DRAFT;
        const nextGoal = patch.goal !== undefined ? patch.goal : current.goal;
        const nextMode = patch.mode !== undefined ? patch.mode : current.mode;
        const nextKey = `${nextMode}:${nextGoal.trim()}`;
        const keepRequestId =
          current.pendingRequestId !== null &&
          current.pendingRequestKey === nextKey;
        return {
          draftsByBot: {
            ...state.draftsByBot,
            [botId]: {
              ...current,
              goal: nextGoal,
              mode: nextMode,
              pendingRequestId: keepRequestId ? current.pendingRequestId : null,
              pendingRequestKey: keepRequestId
                ? current.pendingRequestKey
                : null,
              error: keepRequestId ? current.error : null,
            },
          },
        };
      });
    },

    clearDraftError: (botId) => {
      set((state) => {
        const current = state.draftsByBot[botId];
        if (!current) return {};
        return {
          draftsByBot: {
            ...state.draftsByBot,
            [botId]: { ...current, error: null },
          },
        };
      });
    },

    startRun: async (botId, mode, goal) => {
      if (startingBots.has(botId)) {
        throw parseBotError({
          code: "conflict",
          message: "[activeRunExists] Start request already in progress",
        });
      }
      startingBots.add(botId);
      const epoch = storeEpoch;

      const existingDraft = get().draftsByBot[botId] ?? EMPTY_COMPOSER_DRAFT;
      const requestKey = `${mode}:${goal.trim()}`;
      const requestId =
        existingDraft.pendingRequestId &&
        existingDraft.pendingRequestKey === requestKey
          ? existingDraft.pendingRequestId
          : ulid();

      set((state) => ({
        draftsByBot: {
          ...state.draftsByBot,
          [botId]: {
            goal,
            mode,
            pendingRequestId: requestId,
            pendingRequestKey: requestKey,
            submitting: true,
            error: null,
          },
        },
      }));

      try {
        let profile = get().profilesById[botId];
        const summary = get().summaries.find((item) => item.id === botId);
        if (!profile && !summary) {
          profile = (await get().loadBotDetail(botId)) ?? undefined;
        }
        const expectedProfileRevision =
          profile?.revision ?? summary?.revision ?? 1;
        const expectedMemoryRevision =
          profile?.memoryRevision ??
          summary?.memoryRevision ??
          get().memoryByBot[botId]?.revision ??
          BOT_EMPTY_MEMORY_REVISION;

        const run = await client.botRunStart({
          botId,
          requestId,
          mode,
          goal,
          expectedProfileRevision,
          expectedMemoryRevision,
        });
        if (epoch !== storeEpoch) return run;

        set((state) => ({
          draftsByBot: {
            ...state.draftsByBot,
            [botId]: {
              goal: "",
              mode,
              pendingRequestId: null,
              pendingRequestKey: null,
              submitting: false,
              error: null,
            },
          },
        }));
        applyRunSnapshot(run, true);
        bumpMutationAndRefreshSummaries();
        return run;
      } catch (error) {
        if (epoch === storeEpoch) {
          const parsed = parseBotError(error);
          const preserveRequestId = parsed.reasonCode !== "idempotencyConflict";
          set((state) => ({
            draftsByBot: {
              ...state.draftsByBot,
              [botId]: {
                goal,
                mode,
                pendingRequestId: preserveRequestId ? requestId : null,
                pendingRequestKey: preserveRequestId ? requestKey : null,
                submitting: false,
                error: parsed,
              },
            },
          }));
        }
        throw error;
      } finally {
        startingBots.delete(botId);
      }
    },

    confirmPlan: (runId, expectedRevision, items) => {
      if (selectIsRunPlanActionBlocked(get(), runId)) {
        const err = parseBotError({
          code: "conflict",
          message:
            "[invalidStateTransition] Bot run is no longer awaiting plan confirmation",
        });
        set((state) => ({
          runActionErrorById: {
            ...state.runActionErrorById,
            [runId]: err,
          },
        }));
        return Promise.reject(err);
      }

      const existingInflight = inflightConfirms.get(runId);
      if (existingInflight) {
        return existingInflight;
      }

      const epoch = storeEpoch;
      set((state) => ({
        confirmingRunIds: { ...state.confirmingRunIds, [runId]: true },
        runActionErrorById: { ...state.runActionErrorById, [runId]: null },
      }));

      const promise = client
        .botPlanConfirm({ runId, expectedRevision, items })
        .then((run) => {
          if (epoch !== storeEpoch) return run;
          applyRunSnapshot(run, false);
          bumpMutationAndRefreshSummaries();
          return run;
        })
        .catch((error: unknown) => {
          if (epoch === storeEpoch) {
            set((state) => ({
              runActionErrorById: {
                ...state.runActionErrorById,
                [runId]: parseBotError(error),
              },
            }));
          }
          throw error;
        })
        .finally(() => {
          if (inflightConfirms.get(runId) === promise) {
            inflightConfirms.delete(runId);
          }
          if (epoch === storeEpoch) {
            set((state) => {
              const { [runId]: _done, ...rest } = state.confirmingRunIds;
              return { confirmingRunIds: rest };
            });
          }
        });

      inflightConfirms.set(runId, promise);
      return promise;
    },

    cancelRun: (runId) => {
      const existingInflight = inflightCancels.get(runId);
      if (existingInflight) {
        return existingInflight;
      }

      const epoch = storeEpoch;
      set((state) => ({
        cancellingRunIds: { ...state.cancellingRunIds, [runId]: true },
        runActionErrorById: { ...state.runActionErrorById, [runId]: null },
      }));

      const promise = client
        .botRunCancel(runId)
        .then((run) => {
          if (epoch !== storeEpoch) return run;
          applyRunSnapshot(run, false);
          bumpMutationAndRefreshSummaries();
          return run;
        })
        .catch((error: unknown) => {
          if (epoch === storeEpoch) {
            set((state) => ({
              runActionErrorById: {
                ...state.runActionErrorById,
                [runId]: parseBotError(error),
              },
            }));
          }
          throw error;
        })
        .finally(() => {
          if (inflightCancels.get(runId) === promise) {
            inflightCancels.delete(runId);
          }
          if (epoch === storeEpoch) {
            set((state) => {
              const { [runId]: _done, ...rest } = state.cancellingRunIds;
              return { cancellingRunIds: rest };
            });
          }
        });

      inflightCancels.set(runId, promise);
      return promise;
    },

    stopAll: () => {
      if (inflightStopAll) {
        return inflightStopAll;
      }

      const epoch = storeEpoch;
      set({ stoppingAll: true });

      const promise = client
        .botStopAll()
        .then((report) => {
          if (epoch !== storeEpoch) return report;
          if (inflightStopAll === promise) {
            inflightStopAll = null;
          }
          // Unify post-stop summary & detail synchronization so affected runs
          // are fetched once under their authoritative post-stop fingerprints,
          // unrelated selected runs are never force-refreshed, pre-stop detail
          // requests are strictly invalidated (never reused on botList fallback),
          // and hung detail requests never hold stoppingAll or block subsequent
          // stopAll() calls.
          const affectedIds = [
            ...new Set<BotRunId>(report.items.map((item) => item.runId)),
          ];
          const reqSeqAtStop = new Map<BotRunId, number>();
          for (const id of affectedIds) {
            const prevSeq = runDetailReqSeq.get(id) ?? 0;
            stopInvalidatedDetailSeq.set(id, prevSeq);
            reqSeqAtStop.set(id, prevSeq);
            inflightRunDetails.delete(id);
            inflightSyncDetails.delete(id);
          }
          set((state) => {
            let nextRunLoadingById = state.runLoadingById;
            let nextRunLoadingFpById = state.runLoadingTargetFingerprintById;
            let nextStopConfirmed = state.stopConfirmedNonActiveStatusByRunId;
            let loadingChanged = false;
            let loadingFpChanged = false;
            let stopConfirmedChanged = false;
            for (const item of report.items) {
              if (
                !isBotRunActiveStatus(item.status) &&
                nextStopConfirmed[item.runId] !== item.status
              ) {
                if (!stopConfirmedChanged) {
                  nextStopConfirmed = { ...nextStopConfirmed };
                  stopConfirmedChanged = true;
                }
                nextStopConfirmed[item.runId] = item.status;
              }
            }
            for (const id of affectedIds) {
              if (nextRunLoadingById[id]) {
                if (!loadingChanged) {
                  nextRunLoadingById = { ...nextRunLoadingById };
                  loadingChanged = true;
                }
                nextRunLoadingById[id] = false;
              }
              if (nextRunLoadingFpById[id] !== undefined) {
                if (!loadingFpChanged) {
                  nextRunLoadingFpById = { ...nextRunLoadingFpById };
                  loadingFpChanged = true;
                }
                delete nextRunLoadingFpById[id];
              }
            }
            return {
              lastStopReport: report,
              stoppingAll: false,
              ...(stopConfirmedChanged
                ? { stopConfirmedNonActiveStatusByRunId: nextStopConfirmed }
                : {}),
              ...(loadingChanged ? { runLoadingById: nextRunLoadingById } : {}),
              ...(loadingFpChanged
                ? { runLoadingTargetFingerprintById: nextRunLoadingFpById }
                : {}),
            };
          });
          const recoverUncoveredAffectedRuns = (
            onlyMissingFromSummaries: boolean,
          ) => {
            if (epoch !== storeEpoch || affectedIds.length === 0) return;
            const stateAfter = get();
            const summaryBotIds = onlyMissingFromSummaries
              ? new Set(stateAfter.summaries.map((summary) => summary.id))
              : null;
            for (const id of affectedIds) {
              const cached = stateAfter.runsById[id];
              if (onlyMissingFromSummaries) {
                if (!cached || !isBotRunActiveStatus(cached.status)) continue;
                if (summaryBotIds?.has(cached.botId)) continue;
              } else if (cached && !isBotRunActiveStatus(cached.status)) {
                continue;
              }
              const currentSeq = runDetailReqSeq.get(id) ?? 0;
              if (
                currentSeq > (reqSeqAtStop.get(id) ?? 0) &&
                (inflightSyncDetails.has(id) ||
                  inflightRunDetails.has(id) ||
                  stateAfter.runLoadingById[id])
              ) {
                continue;
              }
              void stateAfter
                .loadRunDetail(id, { background: true })
                .catch(() => undefined);
            }
          };
          mutationGeneration += 1;
          const summariesPromise = fetchSummariesInternal(
            get().includeArchived,
            false,
            false,
          );
          const expectedSummariesSeq = summariesReqSeq;
          void summariesPromise
            .then(() => {
              if (epoch !== storeEpoch) return;
              if (latestAppliedSummariesSeq >= expectedSummariesSeq) {
                recoverUncoveredAffectedRuns(true);
              } else {
                recoverUncoveredAffectedRuns(false);
              }
            })
            .catch(() => {
              if (epoch !== storeEpoch) return;
              if (latestAppliedSummariesSeq >= expectedSummariesSeq) {
                recoverUncoveredAffectedRuns(true);
                return;
              }
              recoverUncoveredAffectedRuns(false);
            });
          return report;
        })
        .finally(() => {
          if (inflightStopAll === promise) {
            inflightStopAll = null;
            if (epoch === storeEpoch) {
              set({ stoppingAll: false });
            }
          }
        });

      inflightStopAll = promise;
      return promise;
    },

    acceptRun: (runId, expectedRevision) => {
      const existingInflight = inflightAccepts.get(runId);
      if (existingInflight) {
        return existingInflight;
      }

      const epoch = storeEpoch;
      set((state) => ({
        acceptingRunIds: { ...state.acceptingRunIds, [runId]: true },
        runActionErrorById: { ...state.runActionErrorById, [runId]: null },
      }));

      const promise = client
        .botRunAccept({ runId, expectedRevision })
        .then((run) => {
          if (epoch !== storeEpoch) return run;
          applyRunSnapshot(run, false);
          bumpMutationAndRefreshSummaries();
          return run;
        })
        .catch((error: unknown) => {
          if (epoch === storeEpoch) {
            set((state) => ({
              runActionErrorById: {
                ...state.runActionErrorById,
                [runId]: parseBotError(error),
              },
            }));
          }
          throw error;
        })
        .finally(() => {
          if (inflightAccepts.get(runId) === promise) {
            inflightAccepts.delete(runId);
          }
          if (epoch === storeEpoch) {
            set((state) => {
              const { [runId]: _done, ...rest } = state.acceptingRunIds;
              return { acceptingRunIds: rest };
            });
          }
        });

      inflightAccepts.set(runId, promise);
      return promise;
    },

    reconcileRun: (runId, expectedRevision, action) => {
      const existingInflight = inflightReconciles.get(runId);
      if (existingInflight) {
        return existingInflight;
      }

      const epoch = storeEpoch;
      set((state) => ({
        reconcilingRunIds: { ...state.reconcilingRunIds, [runId]: true },
        runActionErrorById: { ...state.runActionErrorById, [runId]: null },
      }));

      const promise = client
        .botRunReconcile({ runId, expectedRevision, action })
        .then((run) => {
          if (epoch !== storeEpoch) return run;
          applyRunSnapshot(run, false);
          bumpMutationAndRefreshSummaries();
          return run;
        })
        .catch((error: unknown) => {
          if (epoch === storeEpoch) {
            set((state) => ({
              runActionErrorById: {
                ...state.runActionErrorById,
                [runId]: parseBotError(error),
              },
            }));
          }
          throw error;
        })
        .finally(() => {
          if (inflightReconciles.get(runId) === promise) {
            inflightReconciles.delete(runId);
          }
          if (epoch === storeEpoch) {
            set((state) => {
              const { [runId]: _done, ...rest } = state.reconcilingRunIds;
              return { reconcilingRunIds: rest };
            });
          }
        });

      inflightReconciles.set(runId, promise);
      return promise;
    },

    clearRunActionError: (runId) => {
      set((state) => ({
        runActionErrorById: { ...state.runActionErrorById, [runId]: null },
      }));
    },
  };
});

// ---------------------------------------------------------------------------
// Stable selectors exported for WP-160 shell integration & Bot workspace UI
// ---------------------------------------------------------------------------

/** Returns all currently cached BotSummary entries. */
export function selectBotSummaries(state: BotsState): BotSummary[] {
  return state.summaries;
}

/** Number of non-archived Bots currently occupying an active execution slot. */
export function selectActiveBotCount(state: BotsState): number {
  let count = 0;
  for (const summary of state.summaries) {
    if (summary.archived) continue;
    if (summary.currentRun && isBotRunActiveStatus(summary.currentRun.status)) {
      count += 1;
    }
  }
  return count;
}

/** Number of enabled, non-archived Bots. */
export function selectEnabledBotCount(state: BotsState): number {
  let count = 0;
  for (const summary of state.summaries) {
    if (!summary.archived && summary.enabled) {
      count += 1;
    }
  }
  return count;
}

/** Deduplicated pending actions across all non-archived Bots, ordered newest first. */
export function selectPendingActions(state: BotsState): BotPendingAction[] {
  const seen = new Set<string>();
  const actions: BotPendingAction[] = [];
  for (const summary of state.summaries) {
    if (summary.archived) continue;
    for (const action of summary.pendingActions) {
      const dedupKey = `${action.kind}:${action.botId}:${action.runId}:${action.stepId ?? ""}:${action.taskId ?? ""}:${action.turnId ?? ""}:${action.requestId ?? ""}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      actions.push(action);
    }
  }
  return actions.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Pending actions unique to Bots (`planConfirm`, `reviewAccept`, `reconcile`) that do
 * not overlap with existing global approval/question inboxes.
 */
export function selectBotOnlyPendingActions(
  state: BotsState,
): BotPendingAction[] {
  return selectPendingActions(state).filter(
    (action) =>
      action.kind === "planConfirm" ||
      action.kind === "reviewAccept" ||
      action.kind === "reconcile",
  );
}

/** Total pending action count across all non-archived Bots. */
export function selectTotalPendingCount(state: BotsState): number {
  return selectPendingActions(state).length;
}

/**
 * Returns `true` while any Bot has an active slot-occupying Run.
 * Authoritatively driven by `summaries` so stale cached details can never keep polling alive;
 * falls back to `runsById` only for Bots not yet present in `summaries`.
 */
export function selectHasActiveBotRuns(state: BotsState): boolean {
  const summaryByBot = new Map<BotId, BotSummary>();
  for (const summary of state.summaries) {
    summaryByBot.set(summary.id, summary);
    if (summary.currentRun && isBotRunActiveStatus(summary.currentRun.status)) {
      return true;
    }
  }
  for (const run of Object.values(state.runsById)) {
    if (
      run &&
      isBotRunActiveStatus(run.status) &&
      !summaryByBot.has(run.botId)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns the current authoritative summary fingerprint for a specific Run ID,
 * or `"exited"` if the Run is no longer `summary.currentRun` on any Bot.
 */
export function selectRunSummaryFingerprint(
  state: BotsState,
  runId: BotRunId,
): string {
  for (const summary of state.summaries) {
    const cur = summary.currentRun;
    if (cur && cur.id === runId) {
      return computeRunSummaryFingerprint(cur);
    }
  }
  return EXITED_RUN_SUMMARY_FINGERPRINT;
}

/**
 * Returns the freshest known summary fingerprint for a Run ID across BOTH
 * `summaries[].currentRun` and `runsPagesByBot[*].items`, or `"exited"` if
 * neither source contains the Run.
 */
export function selectAuthoritativeRunFingerprint(
  state: BotsState,
  runId: BotRunId,
): string {
  let freshest: BotRunSummary | undefined;
  for (const summary of state.summaries) {
    const cur = summary.currentRun;
    if (cur && cur.id === runId) {
      freshest = freshest ? pickFresherRunSummary(freshest, cur) : cur;
    }
  }
  for (const page of Object.values(state.runsPagesByBot)) {
    if (!page) continue;
    for (const item of page.items) {
      if (item.id === runId) {
        freshest = freshest ? pickFresherRunSummary(freshest, item) : item;
      }
    }
  }
  return computeRunSummaryFingerprint(freshest);
}

/**
 * Pure boolean selector returning whether automatic detail hydration for a Run
 * was already rejected as stale under its current authoritative summary fingerprint.
 */
export function selectIsRunDetailStaleRejected(
  state: BotsState,
  runId: BotRunId,
): boolean {
  const rejectedFp = state.runDetailStaleRejectedFingerprintById[runId];
  if (!rejectedFp) return false;
  return rejectedFp === selectAuthoritativeRunFingerprint(state, runId);
}

function isRunDetailExhaustedForCurrentSummary(
  state: BotsState,
  runId: BotRunId,
): boolean {
  if (!state.runDetailRetryExhaustedById[runId]) {
    return false;
  }
  const recordedFingerprint = state.runDetailExhaustedFingerprintById[runId];
  if (recordedFingerprint === undefined) {
    return true;
  }
  return recordedFingerprint === selectRunSummaryFingerprint(state, runId);
}

/**
 * Pure selector returning Run IDs whose local detail cache lags behind or is missing
 * relative to authoritative Bot summaries (includes exhausted runs for UI banners and
 * manual retry detection; returns a fresh array).
 */
export function selectStaleRunDetailIds(
  state: BotsState,
  context?: StaleRunDetailContext,
): BotRunId[] {
  return [...collectStaleRunDetailTargets(state, context).keys()];
}

/**
 * Pure selector returning stale Run IDs eligible for automatic background detail sync
 * or retry — strictly excluding Runs that have already exhausted automatic retries
 * under their current unchanged summary fingerprint.
 */
export function selectRetryableStaleRunDetailIds(
  state: BotsState,
  context?: StaleRunDetailContext,
): BotRunId[] {
  return selectStaleRunDetailIds(state, context).filter(
    (runId) => !isRunDetailExhaustedForCurrentSummary(state, runId),
  );
}

/**
 * Pure boolean selector returning whether a specific cached Run detail lags behind
 * authoritative Bot summaries or paginated Run summaries.
 */
export function selectIsRunDetailStale(
  state: BotsState,
  runId: BotRunId,
): boolean {
  const cached = state.runsById[runId];
  if (!cached) return false;

  const summary = state.summaries.find((item) => item.id === cached.botId);
  if (summary) {
    const cur = summary.currentRun;
    if (cur && cur.id === runId && isCachedRunStale(cached, cur)) {
      return true;
    }
    if (
      isBotRunActiveStatus(cached.status) &&
      (!cur || cur.id !== runId || !isBotRunActiveStatus(cur.status))
    ) {
      return true;
    }
  }

  const pageItem = state.runsPagesByBot[cached.botId]?.items.find(
    (item) => item.id === runId,
  );
  if (pageItem && isCachedRunStale(cached, pageItem)) {
    return true;
  }

  return false;
}

/**
 * Pure boolean selector returning whether plan confirmation actions for a Run
 * are blocked because any authoritative source (`stopConfirmedNonActiveStatusByRunId`,
 * cached `runsById`, `summaries[].currentRun`, or `runsPagesByBot`) confirms the
 * Run is no longer in `awaitingPlan`.
 */
export function selectIsRunPlanActionBlocked(
  state: BotsState,
  runId: BotRunId,
): boolean {
  if (state.stopConfirmedNonActiveStatusByRunId[runId] !== undefined) {
    return true;
  }
  const cached = state.runsById[runId];
  if (cached && cached.status !== "awaitingPlan") {
    return true;
  }
  const minRevision = cached?.revision ?? 0;
  let freshestSummary: BotRunSummary | undefined;
  for (const summary of state.summaries) {
    const cur = summary.currentRun;
    if (cur && cur.id === runId) {
      freshestSummary = freshestSummary
        ? pickFresherRunSummary(freshestSummary, cur)
        : cur;
    }
  }
  for (const page of Object.values(state.runsPagesByBot)) {
    if (!page) continue;
    for (const item of page.items) {
      if (item.id === runId) {
        freshestSummary = freshestSummary
          ? pickFresherRunSummary(freshestSummary, item)
          : item;
      }
    }
  }
  if (
    freshestSummary &&
    freshestSummary.revision >= minRevision &&
    freshestSummary.status !== "awaitingPlan"
  ) {
    return true;
  }
  return false;
}

/** Returns all active managed TaskIds across Bots so WP-160 can correlate task events. */
export function selectActiveBotTaskIds(state: BotsState): TaskId[] {
  const ids = new Set<TaskId>();
  for (const summary of state.summaries) {
    for (const taskId of summary.activeTaskIds) {
      ids.add(taskId);
    }
  }
  return [...ids];
}

/** Returns runtime status and pending counts for one Bot (safe fallback if unknown). */
export function selectBotRuntimeSummary(
  state: BotsState,
  botId: BotId,
): BotRuntimeSummary {
  const summary = state.summaries.find((item) => item.id === botId);
  const profile = state.profilesById[botId];
  const status = summary?.currentRun?.status ?? null;
  return {
    isActive: status !== null && isBotRunActiveStatus(status),
    status,
    pendingCount: summary?.pendingCount ?? 0,
    pendingKind: summary?.pendingKind ?? null,
    workspaceMissing:
      summary?.workspaceMissing ?? profile?.workspaceMissing ?? false,
    enabled: summary?.enabled ?? profile?.enabled ?? false,
    archived: summary?.archived ?? profile?.archived ?? false,
  };
}
