import {
  BOT_EMPTY_MEMORY_REVISION,
  type BotId,
  type BotMemory,
  type BotPendingAction,
  type BotPendingKind,
  type BotPlanConfirmItem,
  type BotProfile,
  type BotReasonCode,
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

function appendMemoryExcerpt(base: string, excerpt: string): string {
  const trimmedExcerpt = excerpt.trim();
  if (!trimmedExcerpt) return base;
  const trimmedBase = base.trimEnd();
  if (!trimmedBase) return `${trimmedExcerpt}\n`;
  return `${trimmedBase}\n\n${trimmedExcerpt}\n`;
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
  runErrorById: Record<BotRunId, BotActionError | null>;

  memoryByBot: Record<BotId, BotMemory | undefined>;
  memoryLoadingByBot: Record<BotId, boolean>;
  memorySavingByBot: Record<BotId, boolean>;
  memoryErrorByBot: Record<BotId, BotActionError | null>;
  memoryDraftByBot: Record<BotId, string | undefined>;
  memoryConflictByBot: Record<BotId, boolean>;
  memoryDraftFromResultByBot: Record<BotId, boolean>;

  draftsByBot: Record<BotId, BotComposerDraft | undefined>;

  confirmingRunIds: Record<BotRunId, boolean>;
  cancellingRunIds: Record<BotRunId, boolean>;
  acceptingRunIds: Record<BotRunId, boolean>;
  savingBotIds: Record<string, boolean>;
  stoppingAll: boolean;
  lastStopReport: BotStopReport | null;
  runActionErrorById: Record<BotRunId, BotActionError | null>;

  /** Injects a custom BraidApi client (primarily for tests/embedding; pass null to restore default). */
  setApi: (client: BraidApi | null) => void;
  /** Resets all store state, in-flight deduplication handles, and sequence counters. */
  reset: () => void;

  /** Loads Bot summaries (never fetches botMemoryGet). */
  loadSummaries: (includeArchived?: boolean) => Promise<BotSummary[]>;
  /** Deduplicated summary refresh; discards out-of-order stale responses. */
  refreshSummaries: (includeArchived?: boolean) => Promise<BotSummary[]>;

  selectBot: (botId: BotId | null) => void;
  selectRun: (runId: BotRunId | null) => void;

  loadBotDetail: (botId: BotId) => Promise<BotProfile | null>;
  loadRuns: (
    botId: BotId,
    reset?: boolean,
    limit?: number,
  ) => Promise<BotRunPage | null>;
  loadMoreRuns: (botId: BotId, limit?: number) => Promise<BotRunPage | null>;
  loadRunDetail: (runId: BotRunId) => Promise<BotRun | null>;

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
  runErrorById: {} as Record<BotRunId, BotActionError | null>,
  memoryByBot: {} as Record<BotId, BotMemory | undefined>,
  memoryLoadingByBot: {} as Record<BotId, boolean>,
  memorySavingByBot: {} as Record<BotId, boolean>,
  memoryErrorByBot: {} as Record<BotId, BotActionError | null>,
  memoryDraftByBot: {} as Record<BotId, string | undefined>,
  memoryConflictByBot: {} as Record<BotId, boolean>,
  memoryDraftFromResultByBot: {} as Record<BotId, boolean>,
  draftsByBot: {} as Record<BotId, BotComposerDraft | undefined>,
  confirmingRunIds: {} as Record<BotRunId, boolean>,
  cancellingRunIds: {} as Record<BotRunId, boolean>,
  acceptingRunIds: {} as Record<BotRunId, boolean>,
  savingBotIds: {} as Record<string, boolean>,
  stoppingAll: false,
  lastStopReport: null as BotStopReport | null,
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

  const startingBots = new Set<BotId>();
  const inflightConfirms = new Map<BotRunId, Promise<BotRun>>();
  const inflightCancels = new Map<BotRunId, Promise<BotRun>>();
  const inflightAccepts = new Map<BotRunId, Promise<BotRun>>();
  let inflightStopAll: Promise<BotStopReport> | null = null;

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
    startingBots.clear();
    inflightConfirms.clear();
    inflightCancels.clear();
    inflightAccepts.clear();
    inflightStopAll = null;
  }

  function applyRunSnapshot(run: BotRun, selectIfCurrentBot = false) {
    set((state) => {
      const existing = state.runsById[run.id];
      if (existing && run.revision < existing.revision) {
        return {};
      }
      const nextSummary = buildRunSummaryFromRun(run);
      const existingPage = state.runsPagesByBot[run.botId];
      const nextPage: BotRunPageState = existingPage
        ? {
            ...existingPage,
            items: mergeRunSummaryList(existingPage.items, [nextSummary]),
          }
        : {
            items: [nextSummary],
            nextCursor: null,
            hasMore: false,
            loading: false,
            error: null,
          };

      const shouldSelect =
        selectIfCurrentBot && state.selectedBotId === run.botId;

      return {
        runsById: {
          ...state.runsById,
          [run.id]: run,
        },
        runsPagesByBot: {
          ...state.runsPagesByBot,
          [run.botId]: nextPage,
        },
        ...(shouldSelect ? { selectedRunId: run.id } : {}),
      };
    });
  }

  function fetchSummariesInternal(
    includeArchived: boolean,
    deduplicate: boolean,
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
    set({
      includeArchived,
      summariesLoading: true,
      summariesError: null,
    });

    const promise = client
      .botList(includeArchived)
      .then((list) => {
        if (epoch !== storeEpoch || seq < latestAppliedSummariesSeq) {
          return get().summaries;
        }
        // If a newer request already started after this one, let the newer one win.
        if (seq !== summariesReqSeq) {
          return get().summaries;
        }
        latestAppliedSummariesSeq = seq;

        set((state) => {
          // Guard against reverting any single summary to a lower revision than locally cached mutations.
          const reconciled = list.map((summary) => {
            const cachedProfile = state.profilesById[summary.id];
            const cachedRun = summary.currentRun
              ? state.runsById[summary.currentRun.id]
              : undefined;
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

          return {
            summaries: reconciled,
            summariesReady: true,
            summariesLoading: false,
            summariesError: null,
          };
        });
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

    inflightSummaries = {
      includeArchived,
      seq,
      mutationGen: genAtStart,
      promise,
    };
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

    refreshSummaries: (includeArchived) => {
      const targetInclude = includeArchived ?? get().includeArchived;
      return fetchSummariesInternal(targetInclude, true);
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

      set((state) => ({
        profileLoadingById: { ...state.profileLoadingById, [botId]: true },
        profileErrorById: { ...state.profileErrorById, [botId]: null },
      }));

      try {
        const profile = await client.botGet(botId);
        if (epoch !== storeEpoch || profileReqSeq.get(botId) !== seq) {
          return null;
        }
        set((state) => {
          const existing = state.profilesById[botId];
          if (existing && profile.revision < existing.revision) {
            return {
              profileLoadingById: {
                ...state.profileLoadingById,
                [botId]: false,
              },
            };
          }
          return {
            profilesById: { ...state.profilesById, [botId]: profile },
            profileLoadingById: {
              ...state.profileLoadingById,
              [botId]: false,
            },
            profileErrorById: { ...state.profileErrorById, [botId]: null },
          };
        });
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

        set((state) => {
          const current = state.runsPagesByBot[botId];
          const mergedItems = reset
            ? sortRunSummariesDesc(page.items)
            : mergeRunSummaryList(current?.items ?? [], page.items);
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

        return page;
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

    loadRunDetail: async (runId) => {
      const epoch = storeEpoch;
      const seq = (runDetailReqSeq.get(runId) ?? 0) + 1;
      runDetailReqSeq.set(runId, seq);

      set((state) => ({
        runLoadingById: { ...state.runLoadingById, [runId]: true },
        runErrorById: { ...state.runErrorById, [runId]: null },
      }));

      try {
        const run = await client.botRunGet(runId);
        if (epoch !== storeEpoch || runDetailReqSeq.get(runId) !== seq) {
          return null;
        }
        applyRunSnapshot(run, false);
        set((state) => ({
          runLoadingById: { ...state.runLoadingById, [runId]: false },
          runErrorById: { ...state.runErrorById, [runId]: null },
        }));
        return get().runsById[runId] ?? run;
      } catch (error) {
        if (epoch === storeEpoch && runDetailReqSeq.get(runId) === seq) {
          set((state) => ({
            runLoadingById: { ...state.runLoadingById, [runId]: false },
            runErrorById: {
              ...state.runErrorById,
              [runId]: parseBotError(error),
            },
          }));
        }
        throw error;
      }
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

      set((state) => ({
        memoryLoadingByBot: { ...state.memoryLoadingByBot, [botId]: true },
        memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
      }));

      try {
        const memory = await client.botMemoryGet(botId);
        if (epoch !== storeEpoch || memoryReqSeq.get(botId) !== seq) {
          return null;
        }
        const pendingSnippet = pendingMemoryExcerpts.get(botId);
        if (pendingSnippet) {
          pendingMemoryExcerpts.delete(botId);
        }

        set((state) => {
          const existingDraft = state.memoryDraftByBot[botId];
          let nextDraft: string;
          let fromResult = Boolean(state.memoryDraftFromResultByBot[botId]);
          if (options?.preserveDraft && existingDraft !== undefined) {
            nextDraft = pendingSnippet
              ? appendMemoryExcerpt(existingDraft, pendingSnippet)
              : existingDraft;
          } else if (pendingSnippet) {
            nextDraft = appendMemoryExcerpt(memory.markdown, pendingSnippet);
            fromResult = true;
          } else if (
            fromResult &&
            existingDraft !== undefined &&
            existingDraft !== memory.markdown
          ) {
            nextDraft = existingDraft;
          } else {
            nextDraft = memory.markdown;
            fromResult = false;
          }

          const cachedProfile = state.profilesById[botId];
          return {
            memoryByBot: { ...state.memoryByBot, [botId]: memory },
            memoryLoadingByBot: {
              ...state.memoryLoadingByBot,
              [botId]: false,
            },
            memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
            memoryDraftByBot: { ...state.memoryDraftByBot, [botId]: nextDraft },
            memoryConflictByBot: {
              ...state.memoryConflictByBot,
              [botId]: options?.preserveDraft
                ? Boolean(state.memoryConflictByBot[botId])
                : false,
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
        return memory;
      } catch (error) {
        if (epoch === storeEpoch && memoryReqSeq.get(botId) === seq) {
          set((state) => ({
            memoryLoadingByBot: {
              ...state.memoryLoadingByBot,
              [botId]: false,
            },
            memoryErrorByBot: {
              ...state.memoryErrorByBot,
              [botId]: parseBotError(error),
            },
          }));
        }
        throw error;
      }
    },

    setMemoryDraft: (botId, markdown) => {
      set((state) => ({
        memoryDraftByBot: { ...state.memoryDraftByBot, [botId]: markdown },
      }));
    },

    discardMemoryDraft: (botId) => {
      pendingMemoryExcerpts.delete(botId);
      set((state) => ({
        memoryDraftByBot: {
          ...state.memoryDraftByBot,
          [botId]: state.memoryByBot[botId]?.markdown ?? "",
        },
        memoryConflictByBot: { ...state.memoryConflictByBot, [botId]: false },
        memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
        memoryDraftFromResultByBot: {
          ...state.memoryDraftFromResultByBot,
          [botId]: false,
        },
      }));
    },

    appendToMemoryDraft: (botId, excerpt) => {
      const trimmed = excerpt.trim();
      if (!trimmed) return;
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
      const base = state.memoryDraftByBot[botId] ?? loaded.markdown;
      set((curr) => ({
        memoryDraftByBot: {
          ...curr.memoryDraftByBot,
          [botId]: appendMemoryExcerpt(base, trimmed),
        },
        memoryDraftFromResultByBot: {
          ...curr.memoryDraftFromResultByBot,
          [botId]: true,
        },
      }));
    },

    saveMemory: async (botId, markdown, expectedRevision) => {
      const epoch = storeEpoch;
      const stateBefore = get();
      const rev =
        expectedRevision ??
        stateBefore.memoryByBot[botId]?.revision ??
        stateBefore.profilesById[botId]?.memoryRevision ??
        stateBefore.summaries.find((item) => item.id === botId)
          ?.memoryRevision ??
        BOT_EMPTY_MEMORY_REVISION;

      set((state) => ({
        memorySavingByBot: { ...state.memorySavingByBot, [botId]: true },
        memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
        memoryDraftByBot: { ...state.memoryDraftByBot, [botId]: markdown },
      }));

      try {
        const saved = await client.botMemorySave({
          botId,
          markdown,
          expectedRevision: rev,
        });
        if (epoch !== storeEpoch) return saved;
        pendingMemoryExcerpts.delete(botId);

        set((state) => {
          const cachedProfile = state.profilesById[botId];
          return {
            memoryByBot: { ...state.memoryByBot, [botId]: saved },
            memoryDraftByBot: {
              ...state.memoryDraftByBot,
              [botId]: saved.markdown,
            },
            memorySavingByBot: { ...state.memorySavingByBot, [botId]: false },
            memoryConflictByBot: {
              ...state.memoryConflictByBot,
              [botId]: false,
            },
            memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: null },
            memoryDraftFromResultByBot: {
              ...state.memoryDraftFromResultByBot,
              [botId]: false,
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
          const parsed = parseBotError(error);
          set((state) => ({
            memorySavingByBot: { ...state.memorySavingByBot, [botId]: false },
            memoryErrorByBot: { ...state.memoryErrorByBot, [botId]: parsed },
            // Strictly preserve the user's draft on conflict or error.
            memoryDraftByBot: { ...state.memoryDraftByBot, [botId]: markdown },
            memoryConflictByBot: {
              ...state.memoryConflictByBot,
              [botId]:
                parsed.reasonCode === "memoryConflict" ||
                Boolean(state.memoryConflictByBot[botId]),
            },
          }));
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
          get().memoryByBot[botId]?.revision ??
          profile?.memoryRevision ??
          summary?.memoryRevision ??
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
        .then(async (report) => {
          if (epoch !== storeEpoch) return report;
          set({ lastStopReport: report });
          bumpMutationAndRefreshSummaries();
          // Refresh affected loaded runs so active detail views update immediately.
          const affectedIds = new Set<BotRunId>(
            report.items.map((item) => item.runId),
          );
          const selected = get().selectedRunId;
          if (selected && get().runsById[selected]) {
            affectedIds.add(selected);
          }
          await Promise.allSettled(
            [...affectedIds].map((id) => get().loadRunDetail(id)),
          );
          return report;
        })
        .finally(() => {
          if (inflightStopAll === promise) {
            inflightStopAll = null;
          }
          if (epoch === storeEpoch) {
            set({ stoppingAll: false });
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
 * WP-160 and BotsView use this to drive the 3-second polling fallback and pause when idle.
 */
export function selectHasActiveBotRuns(state: BotsState): boolean {
  for (const summary of state.summaries) {
    if (summary.currentRun && isBotRunActiveStatus(summary.currentRun.status)) {
      return true;
    }
  }
  for (const run of Object.values(state.runsById)) {
    if (run && isBotRunActiveStatus(run.status)) {
      return true;
    }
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
