import {
  BOT_LIMITS,
  type BotProfile,
  type BotRun,
  type BotRunId,
  type BotRunMode,
  type BotRunSummary,
  type BotSummary,
  type ProviderInfo,
  type TaskId,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  CheckCheck,
  GitCommitHorizontal,
  MessageSquareText,
  OctagonX,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import {
  Button,
  EmptyState,
  ScrollArea,
  Textarea,
  toast,
} from "../../components/ui";
import { formatDateTime, formatNumber, useI18n, useT } from "../../i18n";
import {
  type BotActionError,
  EMPTY_COMPOSER_DRAFT,
  isBotRunActiveStatus,
  selectIsRunDetailStale,
  selectIsRunDetailStaleRejected,
  selectIsRunPlanActionBlocked,
  useBotsStore,
  utf8ByteLength,
} from "../../stores/bots";
import { BotRunStatusBadge, BotVerificationBadge } from "./BotAvatarIcon";
import { BotPlanConfirmCard } from "./BotPlanConfirmCard";
import { BotReconcileBanner } from "./BotReconcileBanner";
import { BotStepList } from "./BotStepList";
import {
  collectRecipientClis,
  formatBotActionError,
  formatHostLabel,
  formatProviderName,
  modeLabelKey,
  outcomeLabelKey,
  reasonCodeLabelKey,
  shortCommit,
  usageCompletenessLabelKey,
} from "./helpers";

const MAX_CONCURRENT_RUN_DETAIL_LOADS = 4;

export interface BotChatTabProps {
  profile: BotProfile;
  summary?: BotSummary;
  selectedRunId: BotRunId | null;
  onSelectRun?: (runId: BotRunId | null) => void;
  providers?: readonly ProviderInfo[];
  onOpenTask: (taskId: TaskId) => void;
  onSendExcerptToMemory: (excerpt: string) => void;
}

function BotDelegationCard({
  profile,
  summary,
  run,
  selected,
  providers,
  onOpenTask,
  onSendExcerptToMemory,
  onReopenInComposer,
  canSendToMemory,
}: {
  profile: BotProfile;
  summary?: BotSummary;
  run: BotRun;
  selected: boolean;
  providers?: readonly ProviderInfo[];
  onOpenTask: (taskId: TaskId) => void;
  onSendExcerptToMemory: (excerpt: string) => void;
  onReopenInComposer: (run: BotRun) => void;
  canSendToMemory: boolean;
}) {
  const { locale, t } = useI18n();
  const cancelRun = useBotsStore((state) => state.cancelRun);
  const acceptRun = useBotsStore((state) => state.acceptRun);
  const loadRunDetail = useBotsStore((state) => state.loadRunDetail);
  const cancelling = useBotsStore((state) =>
    Boolean(state.cancellingRunIds[run.id]),
  );
  const accepting = useBotsStore((state) =>
    Boolean(state.acceptingRunIds[run.id]),
  );
  const actionError = useBotsStore(
    (state) => state.runActionErrorById[run.id] ?? null,
  );
  const runDetailError = useBotsStore(
    (state) => state.runErrorById[run.id] ?? null,
  );
  const runDetailLoading = useBotsStore((state) =>
    Boolean(state.runLoadingById[run.id]),
  );
  const isDetailStale = useBotsStore((state) =>
    selectIsRunDetailStale(state, run.id),
  );
  const detailRetryExhausted = useBotsStore((state) =>
    Boolean(state.runDetailRetryExhaustedById[run.id]),
  );
  const isPlanActionBlocked = useBotsStore((state) =>
    selectIsRunPlanActionBlocked(state, run.id),
  );
  const showStaleDetailBanner =
    runDetailError !== null || (isDetailStale && detailRetryExhausted);

  const isActive = isBotRunActiveStatus(run.status);
  const canCancel = run.status === "planning" || run.status === "executing";
  const canAccept = run.status === "review" && run.acceptedAt == null;
  const canReopen =
    run.status === "failed" ||
    run.status === "partial" ||
    run.status === "cancelled" ||
    run.status === "interrupted";

  async function handleCancel() {
    try {
      await cancelRun(run.id);
      toast(t("bots.chat.cancelledToast"));
    } catch {
      // Shown inline via actionError
    }
  }

  async function handleAccept() {
    try {
      await acceptRun(run.id, run.revision);
      toast(t("bots.chat.acceptedToast"));
    } catch {
      // Shown inline via actionError
    }
  }

  return (
    <article
      className="bots-run-card"
      data-run-id={run.id}
      data-selected={selected || undefined}
      data-run-status={run.status}
    >
      <header className="bots-run-card-head">
        <div className="bots-run-card-head-left">
          <BotRunStatusBadge status={run.status} />
          <span className="bots-mini-tag" data-tone="neutral">
            {t(modeLabelKey(run.mode))}
          </span>
          <span className="bots-mono bots-muted">
            {t("bots.chat.revisionTag", { revision: run.revision })}
          </span>
        </div>
        <div className="bots-run-card-head-right">
          <span className="bots-muted bots-run-time">
            {formatDateTime(
              run.createdAt,
              {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
              },
              locale,
            )}
          </span>
        </div>
      </header>

      <div className="bots-run-goal" data-selection-zone="true">
        <p>{run.goal}</p>
      </div>

      <div className="bots-run-baseline-row">
        <GitCommitHorizontal size={12} aria-hidden="true" />
        <span className="bots-mono">
          {t("bots.chat.baseCommitLabel", {
            branch: run.baseBranch ?? "HEAD",
            commit: shortCommit(run.baseCommit),
          })}
        </span>
        <span className="bots-muted">· {t("bots.chat.baselineNotice")}</span>
      </div>

      {run.status === "cancelling" && (
        <div className="bots-banner" data-tone="warning" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t("bots.chat.cancellingBanner")}</span>
        </div>
      )}

      {run.status === "reconciling" && (
        <BotReconcileBanner run={run} onOpenTask={onOpenTask} />
      )}

      {showStaleDetailBanner && (
        <div
          className="bots-banner"
          data-tone={runDetailError ? "danger" : "warning"}
          data-testid="bot-run-stale-detail-banner"
          role="alert"
        >
          <AlertTriangle size={14} aria-hidden="true" />
          <div className="bots-banner-body">
            <span>
              {runDetailError && isDetailStale
                ? t("bots.chat.staleDetailErrorBanner", {
                    error: formatBotActionError(runDetailError, t),
                  })
                : runDetailError
                  ? t("bots.chat.detailLoadErrorBanner", {
                      error: formatBotActionError(runDetailError, t),
                    })
                  : t("bots.chat.staleDetailExhaustedBanner")}
            </span>
            <div>
              <Button
                type="button"
                variant="default"
                disabled={runDetailLoading}
                onClick={() =>
                  void loadRunDetail(run.id).catch(() => undefined)
                }
              >
                <RefreshCw
                  size={12}
                  className={runDetailLoading ? "bots-spin-icon" : undefined}
                  aria-hidden="true"
                />
                <span>{t("bots.chat.retryLoadDetail")}</span>
              </Button>
            </div>
          </div>
        </div>
      )}

      {run.rawPlanOutput && (
        <div className="bots-raw-plan-box" role="alert">
          <div className="bots-raw-plan-head">
            <AlertTriangle size={14} aria-hidden="true" />
            <strong>{t("bots.chat.rawPlanTitle")}</strong>
          </div>
          <p className="bots-field-hint">{t("bots.chat.rawPlanDesc")}</p>
          <pre className="bots-raw-plan-pre" data-selection-zone="true">
            {run.rawPlanOutput}
          </pre>
        </div>
      )}

      {run.status === "awaitingPlan" && run.plan && !isPlanActionBlocked && (
        <BotPlanConfirmCard
          profile={profile}
          summary={summary}
          run={run}
          providers={providers}
        />
      )}

      {run.plan?.confirmedAt != null && run.status !== "awaitingPlan" && (
        <div className="bots-plan-confirmed-line">
          <span>
            {t("bots.plan.confirmedAt", {
              time: formatDateTime(
                run.plan.confirmedAt,
                {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                  hourCycle: "h23",
                },
                locale,
              ),
            })}
          </span>
        </div>
      )}

      <BotStepList
        steps={run.steps}
        providers={providers}
        onOpenTask={onOpenTask}
        onSendExcerptToMemory={onSendExcerptToMemory}
        canSendToMemory={canSendToMemory}
      />

      {run.result && (
        <section
          className="bots-result-box"
          aria-label={t("bots.runs.sectionResult")}
        >
          <div className="bots-result-head">
            <span
              className="bots-mini-tag"
              data-tone={
                run.result.outcome === "succeeded"
                  ? "done"
                  : run.result.outcome === "partial"
                    ? "warning"
                    : run.result.outcome === "failed"
                      ? "danger"
                      : "muted"
              }
            >
              {t(outcomeLabelKey(run.result.outcome))}
            </span>
            <BotVerificationBadge
              status={run.result.verificationStatus}
              hasEvidence={run.result.hasVerificationEvidence}
            />
            <span className="bots-mini-tag" data-tone="neutral">
              {t(usageCompletenessLabelKey(run.result.usage.completeness))}
            </span>
          </div>

          <p className="bots-field-hint">
            {run.result.verificationStatus === "unverified"
              ? t("bots.verification.unverifiedDefaultNote")
              : (run.result.verificationNote ?? "")}
          </p>

          <div className="bots-result-stats">
            <span>
              {t("bots.usage.tokensSummary", {
                total: formatNumber(
                  run.result.usage.totalTokens,
                  undefined,
                  locale,
                ),
                input: formatNumber(
                  run.result.usage.inputTokens,
                  undefined,
                  locale,
                ),
                output: formatNumber(
                  run.result.usage.outputTokens,
                  undefined,
                  locale,
                ),
              })}
            </span>
            {run.result.usage.unmeasuredSteps > 0 && (
              <span className="bots-muted">
                ·{" "}
                {t("bots.usage.measuredCounts", {
                  measured: run.result.usage.measuredSteps,
                  unmeasured: run.result.usage.unmeasuredSteps,
                })}
              </span>
            )}
            {run.result.diffStats.files > 0 && (
              <span className="bots-mono">
                ·{" "}
                {t("bots.chat.diffStats", {
                  files: run.result.diffStats.files,
                  additions: run.result.diffStats.additions,
                  deletions: run.result.diffStats.deletions,
                })}
              </span>
            )}
          </div>

          {run.reasonCode && run.status !== "review" && (
            <p className="bots-field-hint">
              {t(reasonCodeLabelKey(run.reasonCode))}
            </p>
          )}
        </section>
      )}

      {actionError &&
        (run.status !== "awaitingPlan" || isPlanActionBlocked) && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <div className="bots-banner-body">
              <span>{formatBotActionError(actionError, t)}</span>
              {actionError.reasonCode === "revisionMismatch" && (
                <Button
                  type="button"
                  variant="default"
                  onClick={() => void loadRunDetail(run.id)}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>{t("bots.chat.refreshRun")}</span>
                </Button>
              )}
            </div>
          </div>
        )}

      <footer className="bots-run-card-footer">
        <div className="bots-run-card-footer-left">
          {run.acceptedAt != null ? (
            <span className="bots-accepted-badge">
              <CheckCheck size={13} aria-hidden="true" />
              <span>
                {t("bots.chat.acceptedRecord", {
                  time: formatDateTime(
                    run.acceptedAt,
                    {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                      hourCycle: "h23",
                    },
                    locale,
                  ),
                })}
              </span>
            </span>
          ) : canAccept ? (
            <div className="bots-accept-group">
              <Button
                type="button"
                variant="primary"
                disabled={accepting}
                onClick={() => void handleAccept()}
              >
                <CheckCheck size={13} aria-hidden="true" />
                <span>
                  {accepting
                    ? t("bots.chat.accepting")
                    : t("bots.chat.acceptRun")}
                </span>
              </Button>
              <span className="bots-field-hint">
                {t("bots.chat.acceptHint")}
              </span>
            </div>
          ) : null}
        </div>

        <div className="bots-run-card-footer-actions">
          {isActive && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => void loadRunDetail(run.id)}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>{t("bots.chat.refreshRun")}</span>
            </Button>
          )}
          {canCancel && (
            <Button
              type="button"
              variant="danger"
              disabled={cancelling}
              onClick={() => void handleCancel()}
            >
              <OctagonX size={13} aria-hidden="true" />
              <span>
                {cancelling
                  ? t("bots.chat.cancellingLabel")
                  : t("bots.chat.cancelRun")}
              </span>
            </Button>
          )}
          {canReopen && (
            <Button
              type="button"
              variant="default"
              onClick={() => onReopenInComposer(run)}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t("bots.chat.reopenInComposer")}</span>
            </Button>
          )}
        </div>
      </footer>
    </article>
  );
}

function BotDelegationSummaryPlaceholder({
  runSummary,
  selected,
  loading,
  error,
  onRetry,
}: {
  runSummary: BotRunSummary;
  selected: boolean;
  loading: boolean;
  error: BotActionError | null;
  onRetry: () => void;
}) {
  const { locale, t } = useI18n();
  const detailRetryExhausted = useBotsStore((state) =>
    Boolean(state.runDetailRetryExhaustedById[runSummary.id]),
  );
  const detailStaleRejected = useBotsStore((state) =>
    selectIsRunDetailStaleRejected(state, runSummary.id),
  );
  const showStaleFallback =
    !loading && (detailRetryExhausted || detailStaleRejected);
  return (
    <article
      className="bots-run-card bots-run-card--placeholder"
      data-run-id={runSummary.id}
      data-selected={selected || undefined}
      data-run-status={runSummary.status}
      data-placeholder="true"
    >
      <header className="bots-run-card-head">
        <div className="bots-run-card-head-left">
          <BotRunStatusBadge status={runSummary.status} />
          <span className="bots-mini-tag" data-tone="neutral">
            {t(modeLabelKey(runSummary.mode))}
          </span>
          <span className="bots-mono bots-muted">
            {t("bots.chat.revisionTag", { revision: runSummary.revision })}
          </span>
        </div>
        <div className="bots-run-card-head-right">
          <span className="bots-muted bots-run-time">
            {formatDateTime(
              runSummary.createdAt,
              {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
              },
              locale,
            )}
          </span>
        </div>
      </header>

      <div className="bots-run-goal" data-selection-zone="true">
        <p>{runSummary.goalPreview}</p>
      </div>

      <div className="bots-run-placeholder-meta">
        <span>
          {t("bots.runs.stepsCount", {
            done: runSummary.completedStepCount,
            total: runSummary.stepCount,
          })}
        </span>
        <BotVerificationBadge status={runSummary.verificationStatus} />
      </div>

      {error ? (
        <div
          className="bots-banner"
          data-tone="danger"
          data-testid="bot-run-stale-detail-banner"
          role="alert"
        >
          <AlertTriangle size={14} aria-hidden="true" />
          <div className="bots-banner-body">
            <span>{formatBotActionError(error, t)}</span>
            <div>
              <Button
                type="button"
                variant="default"
                disabled={loading}
                onClick={onRetry}
              >
                <RefreshCw
                  size={12}
                  className={loading ? "bots-spin-icon" : undefined}
                  aria-hidden="true"
                />
                <span>{t("bots.chat.retryLoadDetail")}</span>
              </Button>
            </div>
          </div>
        </div>
      ) : showStaleFallback ? (
        <div
          className="bots-banner"
          data-tone="warning"
          data-testid="bot-run-stale-detail-banner"
          role="alert"
        >
          <AlertTriangle size={14} aria-hidden="true" />
          <div className="bots-banner-body">
            <span>{t("bots.chat.staleDetailExhaustedBanner")}</span>
            <div>
              <Button
                type="button"
                variant="default"
                disabled={loading}
                onClick={onRetry}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>{t("bots.chat.retryLoadDetail")}</span>
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="bots-run-placeholder-status" role="status">
          <RefreshCw
            size={12}
            className={loading ? "bots-spin-icon" : undefined}
            aria-hidden="true"
          />
          <span>{t("bots.chat.loadingRunDetail")}</span>
        </div>
      )}
    </article>
  );
}

/** Chat (Delegation) tab: per-delegation feed + isolated per-Bot composer with risk disclosure. */
export function BotChatTab({
  profile,
  summary,
  selectedRunId,
  onSelectRun,
  providers,
  onOpenTask,
  onSendExcerptToMemory,
}: BotChatTabProps) {
  const t = useT();
  const page = useBotsStore((state) => state.runsPagesByBot[profile.id]);
  const runsById = useBotsStore((state) => state.runsById);
  const runLoadingById = useBotsStore((state) => state.runLoadingById);
  const runErrorById = useBotsStore((state) => state.runErrorById);
  const runDetailRetryExhaustedById = useBotsStore(
    (state) => state.runDetailRetryExhaustedById,
  );
  const draft = useBotsStore(
    (state) => state.draftsByBot[profile.id] ?? EMPTY_COMPOSER_DRAFT,
  );
  const setDraft = useBotsStore((state) => state.setDraft);
  const clearDraftError = useBotsStore((state) => state.clearDraftError);
  const startRun = useBotsStore((state) => state.startRun);
  const loadRunDetail = useBotsStore((state) => state.loadRunDetail);
  const loadMoreRuns = useBotsStore((state) => state.loadMoreRuns);
  const loadBotDetail = useBotsStore((state) => state.loadBotDetail);
  const loadMemory = useBotsStore((state) => state.loadMemory);
  const refreshSummaries = useBotsStore((state) => state.refreshSummaries);
  const [refreshingRevisions, setRefreshingRevisions] = useState(false);

  const runSummaries = useMemo(() => {
    const base = page?.items ?? [];
    const cur = summary?.currentRun;
    if (!cur || cur.botId !== profile.id) {
      return base;
    }
    const existingIdx = base.findIndex((item) => item.id === cur.id);
    if (existingIdx >= 0) {
      if (cur.revision >= base[existingIdx].revision) {
        const next = base.slice();
        next[existingIdx] = cur;
        return next;
      }
      return base;
    }
    return [cur, ...base];
  }, [page?.items, summary?.currentRun, profile.id]);

  // Load full details for ALL paginated runs (no hardcoded slice cap) plus any deep-linked selectedRunId.
  const targetDetailIds = useMemo(() => {
    const ids = new Set<BotRunId>();
    for (const item of runSummaries) {
      ids.add(item.id);
    }
    if (selectedRunId) {
      const belongsToBot =
        runSummaries.some((r) => r.id === selectedRunId) ||
        runsById[selectedRunId]?.botId === profile.id;
      if (belongsToBot) {
        ids.add(selectedRunId);
      }
    }
    return [...ids];
  }, [runSummaries, selectedRunId, runsById, profile.id]);

  useEffect(() => {
    const storeState = useBotsStore.getState();
    let activeCount = 0;
    for (const id of targetDetailIds) {
      if (runLoadingById[id] || storeState.runLoadingById[id]) activeCount += 1;
    }
    if (activeCount >= MAX_CONCURRENT_RUN_DETAIL_LOADS) return;

    let remainingSlots = MAX_CONCURRENT_RUN_DETAIL_LOADS - activeCount;
    for (const id of targetDetailIds) {
      if (remainingSlots <= 0) break;
      if (
        !runsById[id] &&
        !runLoadingById[id] &&
        !runErrorById[id] &&
        !runDetailRetryExhaustedById[id] &&
        !storeState.runsById[id] &&
        !storeState.runLoadingById[id] &&
        !storeState.runErrorById[id] &&
        !storeState.runDetailRetryExhaustedById[id] &&
        !selectIsRunDetailStaleRejected(storeState, id)
      ) {
        remainingSlots -= 1;
        void loadRunDetail(id, { background: true }).catch(() => undefined);
      }
    }
  }, [
    targetDetailIds,
    runsById,
    runLoadingById,
    runErrorById,
    runDetailRetryExhaustedById,
    loadRunDetail,
  ]);

  // Display runs in chronological order (oldest -> newest) so the newest delegation sits above the composer.
  // Runs whose full detail has not loaded yet render a lightweight summary/loading placeholder card.
  const orderedFeedEntries = useMemo(() => {
    type FeedEntry =
      | { kind: "full"; id: BotRunId; createdAt: number; run: BotRun }
      | {
          kind: "summary";
          id: BotRunId;
          createdAt: number;
          runSummary: BotRunSummary;
        };

    const entries: FeedEntry[] = [];
    const seen = new Set<BotRunId>();
    for (const item of runSummaries) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const full = runsById[item.id];
      if (full) {
        entries.push({
          kind: "full",
          id: full.id,
          createdAt: full.createdAt,
          run: full,
        });
      } else {
        entries.push({
          kind: "summary",
          id: item.id,
          createdAt: item.createdAt,
          runSummary: item,
        });
      }
    }
    if (
      selectedRunId &&
      runsById[selectedRunId]?.botId === profile.id &&
      !seen.has(selectedRunId)
    ) {
      const selectedFull = runsById[selectedRunId] as BotRun;
      entries.push({
        kind: "full",
        id: selectedFull.id,
        createdAt: selectedFull.createdAt,
        run: selectedFull,
      });
    }
    return entries.sort((a, b) =>
      a.createdAt !== b.createdAt
        ? a.createdAt - b.createdAt
        : a.id.localeCompare(b.id),
    );
  }, [runSummaries, runsById, selectedRunId, profile.id]);

  const hasActiveRun = useMemo(() => {
    if (summary) {
      return Boolean(
        summary.currentRun && isBotRunActiveStatus(summary.currentRun.status),
      );
    }
    return orderedFeedEntries.some((entry) =>
      entry.kind === "full"
        ? isBotRunActiveStatus(entry.run.status)
        : isBotRunActiveStatus(entry.runSummary.status),
    );
  }, [summary, orderedFeedEntries]);

  const blockedReason = profile.workspaceMissing
    ? t("bots.chat.blockedMissingWorkspace")
    : profile.archived
      ? t("bots.chat.blockedArchived")
      : !profile.enabled
        ? t("bots.chat.blockedDisabled")
        : hasActiveRun
          ? t("bots.chat.blockedActiveRun")
          : null;

  const canSendToMemory =
    !profile.workspaceMissing && !profile.archived && !hasActiveRun;

  const goalBytes = utf8ByteLength(draft.goal);
  const goalTooLong = goalBytes > BOT_LIMITS.maxGoalBytes;

  const recipientsText = useMemo(() => {
    if (draft.mode === "answer") {
      const coordName = formatProviderName(
        profile.coordinator.provider,
        providers,
      );
      return profile.coordinator.model
        ? `${coordName} (${profile.coordinator.model})`
        : coordName;
    }
    return collectRecipientClis(profile, providers).join(", ");
  }, [draft.mode, profile, providers]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (blockedReason || draft.submitting || goalTooLong) return;
    const trimmed = draft.goal.trim();
    if (!trimmed) return;
    try {
      const created = await startRun(profile.id, draft.mode, draft.goal);
      onSelectRun?.(created.id);
    } catch {
      // Preserved in store draft.error along with draft.goal & draft.pendingRequestId
    }
  }

  function handleReopenInComposer(run: BotRun) {
    setDraft(profile.id, { goal: run.goal, mode: run.mode });
    toast(t("bots.chat.reopenedToast"));
  }

  async function handleRefreshRevisions() {
    if (refreshingRevisions) return;
    setRefreshingRevisions(true);
    try {
      const hasLoadedMemory = Boolean(
        useBotsStore.getState().memoryByBot[profile.id],
      );
      await Promise.allSettled([
        loadBotDetail(profile.id),
        refreshSummaries(),
        hasLoadedMemory ? loadMemory(profile.id) : Promise.resolve(null),
      ]);
      clearDraftError(profile.id);
    } finally {
      setRefreshingRevisions(false);
    }
  }

  const hostLabel = formatHostLabel(profile.sshHostId, t);

  return (
    <section className="bots-chat-tab" aria-label={t("bots.chat.aria")}>
      <ScrollArea className="bots-chat-feed-scroll">
        <div className="bots-chat-feed">
          {page?.hasMore && (
            <div className="bots-chat-load-more">
              <Button
                type="button"
                variant="ghost"
                disabled={page.loading}
                onClick={() => void loadMoreRuns(profile.id)}
              >
                {page.loading
                  ? t("common.loadingEllipsis")
                  : t("bots.chat.loadEarlier")}
              </Button>
            </div>
          )}

          {orderedFeedEntries.length === 0 ? (
            <EmptyState
              icon={<MessageSquareText size={26} aria-hidden="true" />}
              title={t("bots.chat.emptyTitle")}
            >
              <p className="bots-empty-desc">{t("bots.chat.emptyDesc")}</p>
            </EmptyState>
          ) : (
            orderedFeedEntries.map((entry) =>
              entry.kind === "full" ? (
                <BotDelegationCard
                  key={entry.id}
                  profile={profile}
                  summary={summary}
                  run={entry.run}
                  selected={entry.id === selectedRunId}
                  providers={providers}
                  onOpenTask={onOpenTask}
                  onSendExcerptToMemory={onSendExcerptToMemory}
                  onReopenInComposer={handleReopenInComposer}
                  canSendToMemory={canSendToMemory}
                />
              ) : (
                <BotDelegationSummaryPlaceholder
                  key={entry.id}
                  runSummary={entry.runSummary}
                  selected={entry.id === selectedRunId}
                  loading={Boolean(runLoadingById[entry.id])}
                  error={runErrorById[entry.id] ?? null}
                  onRetry={() =>
                    void loadRunDetail(entry.id).catch(() => undefined)
                  }
                />
              ),
            )
          )}
        </div>
      </ScrollArea>

      <form
        className="bots-composer"
        aria-label={t("bots.chat.composerAria")}
        onSubmit={handleSubmit}
      >
        <div className="bots-composer-top">
          <fieldset className="bots-mode-toggle bots-fieldset-reset">
            <legend className="sr-only">{t("bots.chat.modeGroupAria")}</legend>
            {(["answer", "plan"] as const).map((mode: BotRunMode) => {
              const checked = draft.mode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={checked}
                  className="bots-mode-option"
                  data-selected={checked || undefined}
                  disabled={draft.submitting}
                  onClick={() => setDraft(profile.id, { mode })}
                >
                  {mode === "plan" && <Sparkles size={12} aria-hidden="true" />}
                  <span>{t(modeLabelKey(mode))}</span>
                </button>
              );
            })}
          </fieldset>
          <span className="bots-composer-mode-desc">
            {draft.mode === "plan"
              ? t("bots.mode.planDesc")
              : t("bots.mode.answerDesc")}
          </span>
        </div>

        <div className="bots-composer-disclosures">
          <span>
            {t("bots.chat.recipientsLabel", {
              host: hostLabel,
              targets: recipientsText,
            })}
          </span>
          <span>
            {t("bots.chat.baselineNotice")} {t("bots.chat.isolationNotice")}
          </span>
        </div>

        {blockedReason && (
          <div className="bots-banner" data-tone="warning" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{blockedReason}</span>
          </div>
        )}

        {draft.error && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <ShieldAlert size={14} aria-hidden="true" />
            <div className="bots-banner-body">
              <span>{formatBotActionError(draft.error, t)}</span>
              {draft.pendingRequestId && (
                <span className="bots-field-hint bots-mono">
                  {t("bots.chat.retrySameRequestHint", {
                    requestId: draft.pendingRequestId,
                  })}
                </span>
              )}
              {(draft.error.reasonCode === "revisionMismatch" ||
                draft.error.reasonCode === "memoryConflict") && (
                <Button
                  type="button"
                  variant="default"
                  disabled={refreshingRevisions}
                  onClick={() => void handleRefreshRevisions()}
                >
                  <RefreshCw
                    size={12}
                    className={
                      refreshingRevisions ? "bots-spin-icon" : undefined
                    }
                    aria-hidden="true"
                  />
                  <span>{t("bots.chat.refreshAndRetry")}</span>
                </Button>
              )}
            </div>
          </div>
        )}

        <div className="bots-composer-input-wrap">
          <div className="bots-field-head">
            <label htmlFor={`bot-goal-${profile.id}`}>
              {t("bots.chat.goalLabel")}
            </label>
            <span
              className="bots-byte-count"
              data-over={goalTooLong || undefined}
            >
              {t("bots.editor.bytesCount", {
                used: goalBytes,
                max: BOT_LIMITS.maxGoalBytes,
              })}
            </span>
          </div>
          <Textarea
            id={`bot-goal-${profile.id}`}
            rows={3}
            value={draft.goal}
            disabled={Boolean(blockedReason) || draft.submitting}
            placeholder={t("bots.chat.goalPlaceholder")}
            onChange={(e) => setDraft(profile.id, { goal: e.target.value })}
          />
          {goalTooLong && (
            <p className="bots-field-error" role="alert">
              {t("bots.chat.goalTooLong", {
                used: goalBytes,
                max: BOT_LIMITS.maxGoalBytes,
              })}
            </p>
          )}
        </div>

        <div className="bots-composer-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={
              Boolean(blockedReason) ||
              draft.submitting ||
              goalTooLong ||
              draft.goal.trim().length === 0
            }
          >
            <Send size={13} aria-hidden="true" />
            <span>
              {draft.submitting
                ? t("bots.chat.sending")
                : draft.pendingRequestId && draft.error
                  ? t("bots.chat.retrySend")
                  : t("bots.chat.send")}
            </span>
          </Button>
        </div>
      </form>
    </section>
  );
}
