import type {
  ProviderUsage,
  UsageCycleRecord,
  UsageCycleStatus,
  UsageSubscription,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  Archive,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Chip,
  Dialog,
  EmptyState,
  IconButton,
  ProviderDot,
  Select,
} from "../../components/ui";
import { formatNumber, useI18n } from "../../i18n";
import { useUsageAnalyticsStore } from "../../stores/usage-analytics";
import { formatTokens } from "./ContextWindowRing";
import { QuotaUsageDonut } from "./QuotaUsageDonut";
import {
  type CycleGapSuggestion,
  clearDismissedCycleGapKeys,
  dismissCycleGap,
  isCycleNearResetAndStale,
  loadDismissedCycleGapKeys,
  type VerifiedCycleGap,
  verifyCycleGaps,
} from "./quota-cycle-rollover";
import {
  cycleWindowHours,
  formatCycleDateTime,
  formatResetCountdown,
  formatTokensFull,
  PAGE_SIZE_OPTIONS,
  paginate,
} from "./quota-cycle-utils";
import {
  cycleMatchHintText,
  cycleShortLabel,
  formatCycleLabel,
  pickLiveQuotaItem,
} from "./usage-shared";
import "./quota-cycle-gaps.css";

const ARCHIVE_CHOICES = [
  "naturalRefresh",
  "earlyReset",
  "subscriptionEnded",
] as const satisfies readonly UsageCycleStatus[];

const REASON_FILTERS = [
  "naturalRefresh",
  "earlyReset",
  "subscriptionEnded",
  "manual",
] as const satisfies readonly UsageCycleStatus[];

/** Provider id used for the colour dot of a record (via linked subscription). */
function providerIdForRecord(
  record: UsageCycleRecord,
  subscriptions: readonly UsageSubscription[],
): string {
  const sub = subscriptions.find((item) => item.id === record.subscriptionId);
  if (sub?.providers[0]) return sub.providers[0];
  const label = record.providerLabel.toLowerCase();
  if (label.includes("codex") || label.includes("chatgpt")) return "codex";
  if (label.includes("antigravity") || label.includes("agy")) return "agy";
  if (label.includes("claude")) return "claude";
  if (label.includes("opencode")) return "opencode";
  if (label.includes("pi")) return "pi";
  return "acp:custom";
}

export function recordDisplayName(record: UsageCycleRecord): string {
  const parts = [record.providerLabel];
  if (record.accountLabel) parts.push(record.accountLabel);
  if (record.cycleLabel) parts.push(record.cycleLabel);
  return parts.join(" · ");
}

function ReasonBadge({ status }: { status: UsageCycleStatus }) {
  const { t } = useI18n();
  return (
    <span className="quota-reason-badge" data-reason={status}>
      {t(`usage.cycle.status.${status}`)}
    </span>
  );
}

function TokensCell({ record }: { record: UsageCycleRecord }) {
  const { locale, t } = useI18n();
  const hasBreakdown =
    record.tokensInput !== null && record.tokensInput !== undefined;
  const title = hasBreakdown
    ? t("usage.cycle.tokens.tooltip", {
        input: formatTokensFull(record.tokensInput ?? 0, locale),
        cached: formatTokensFull(record.tokensCached ?? 0, locale),
        output: formatTokensFull(record.tokensOutput ?? 0, locale),
      })
    : undefined;
  return (
    <td className="usage-num" title={title}>
      {formatTokensFull(record.tokensTotal, locale)}
    </td>
  );
}

function EffectiveCell({ record }: { record: UsageCycleRecord }) {
  const { locale } = useI18n();
  return (
    <td className="usage-num">
      {record.tokensEffective === null || record.tokensEffective === undefined
        ? "—"
        : formatTokensFull(record.tokensEffective, locale)}
    </td>
  );
}

function CycleIdentityCells({
  record,
  subscriptions,
}: {
  record: UsageCycleRecord;
  subscriptions: readonly UsageSubscription[];
}) {
  return (
    <>
      <td className="quota-cell-provider">
        <span className="quota-provider-inline">
          <ProviderDot provider={providerIdForRecord(record, subscriptions)} />
          <span title={record.providerLabel}>{record.providerLabel}</span>
        </span>
      </td>
      <td className="quota-cell-account">{record.accountLabel || "—"}</td>
      <td>
        <Chip className="usage-cycle-chip">{record.cycleLabel || "—"}</Chip>
      </td>
      <td className="quota-cell-period">
        <span>{formatCycleDateTime(record.periodStartMs)}</span>
        <ArrowRight size={11} aria-hidden="true" />
        <span>{formatCycleDateTime(record.periodEndMs)}</span>
      </td>
    </>
  );
}

export interface CurrentCyclesSectionProps {
  cycles: readonly UsageCycleRecord[];
  subscriptions: readonly UsageSubscription[];
  liveUsage: Record<string, ProviderUsage | null>;
  nowMs: number;
  syncingAll?: boolean;
  syncingCycleIds?: ReadonlySet<string>;
  onAddCycle: (sub?: UsageSubscription) => void;
  onAddSubscription: () => void;
  onEditSubscription: (sub: UsageSubscription) => void;
  onDeleteSubscription: (sub: UsageSubscription) => void;
  onEditCycle: (record: UsageCycleRecord) => void;
  onArchiveCycle: (record: UsageCycleRecord) => void;
  onDeleteCycle: (record: UsageCycleRecord) => void;
  onSyncCycle: (record: UsageCycleRecord) => void;
  onSyncAllCycles: () => void;
}

/** "Current quota cycles" block: subscription chips plus the active-cycle table. */
export function CurrentCyclesSection({
  cycles,
  subscriptions,
  liveUsage,
  nowMs,
  syncingAll = false,
  syncingCycleIds,
  onAddCycle,
  onAddSubscription,
  onEditSubscription,
  onDeleteSubscription,
  onEditCycle,
  onArchiveCycle,
  onDeleteCycle,
  onSyncCycle,
  onSyncAllCycles,
}: CurrentCyclesSectionProps) {
  const { locale, t } = useI18n();
  const hasLinkedCycle = useMemo(
    () =>
      cycles.some(
        (record) =>
          Boolean(record.subscriptionId) &&
          subscriptions.some((sub) => sub.id === record.subscriptionId),
      ),
    [cycles, subscriptions],
  );

  return (
    <section className="usage-section">
      <div className="usage-section-head">
        <div>
          <h2>{t("usage.cycle.section.current")}</h2>
          <p>{t("usage.cycle.section.currentHint")}</p>
        </div>
        {cycles.length > 0 && (
          <div className="quota-section-tools">
            <Button
              disabled={syncingAll || !hasLinkedCycle}
              onClick={onSyncAllCycles}
            >
              <RefreshCw
                size={13}
                className={syncingAll ? "account-quota-spin" : undefined}
                aria-hidden="true"
              />
              <span>
                {syncingAll
                  ? t("usage.cycle.action.syncingAll")
                  : t("usage.cycle.action.syncAll")}
              </span>
            </Button>
          </div>
        )}
      </div>

      <div className="quota-sub-strip">
        <span className="quota-sub-strip-title">
          {t("usage.cycle.subs.title")}
        </span>
        {subscriptions.length === 0 ? (
          <span className="quota-sub-strip-empty">
            {t("usage.cycle.subs.empty")}
          </span>
        ) : (
          subscriptions.map((sub) => (
            <span
              key={sub.id}
              className="quota-sub-chip"
              data-disabled={!sub.enabled || undefined}
            >
              <ProviderDot provider={sub.providers[0] ?? "acp:custom"} />
              <span className="quota-sub-chip-name" title={sub.name}>
                {sub.name}
              </span>
              {sub.accountLabel && (
                <span className="quota-sub-chip-account">
                  {sub.accountLabel}
                </span>
              )}
              <Chip
                className="usage-cycle-chip"
                title={formatCycleLabel(sub, locale)}
              >
                {cycleShortLabel(sub, locale)}
              </Chip>
              {!sub.enabled && (
                <Chip className="usage-paused-chip">
                  {t("usage.dashboard.sub.disabledTag")}
                </Chip>
              )}
              <IconButton
                label={t("usage.dashboard.sub.editAria", { name: sub.name })}
                onClick={() => onEditSubscription(sub)}
              >
                <Pencil size={12} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={t("usage.dashboard.sub.deleteAria", { name: sub.name })}
                onClick={() => onDeleteSubscription(sub)}
              >
                <Trash2 size={12} aria-hidden="true" />
              </IconButton>
            </span>
          ))
        )}
      </div>

      {cycles.length === 0 ? (
        <div className="usage-sub-empty">
          <EmptyState title={t("usage.cycle.empty.currentTitle")}>
            <p>
              {subscriptions.length > 0
                ? t("usage.cycle.empty.currentDesc")
                : t("usage.cycle.empty.noSubscription")}
            </p>
            <div className="usage-sub-empty-presets">
              {subscriptions.length > 0 ? (
                subscriptions
                  .filter((sub) => sub.enabled)
                  .map((sub) => (
                    <Button key={sub.id} onClick={() => onAddCycle(sub)}>
                      {t("usage.cycle.action.addFor", { name: sub.name })}
                    </Button>
                  ))
              ) : (
                <Button onClick={onAddSubscription}>
                  <Plus size={13} aria-hidden="true" />
                  <span>{t("usage.dashboard.action.addSubscription")}</span>
                </Button>
              )}
              <Button onClick={() => onAddCycle()}>
                <Plus size={13} aria-hidden="true" />
                <span>{t("usage.cycle.action.add")}</span>
              </Button>
            </div>
          </EmptyState>
        </div>
      ) : (
        <div className="usage-panel-card usage-table-scroll">
          <table
            className="usage-table quota-table"
            aria-label={t("usage.cycle.tableAria.current")}
          >
            <thead>
              <tr>
                <th scope="col">{t("usage.cycle.table.provider")}</th>
                <th scope="col">{t("usage.cycle.table.account")}</th>
                <th scope="col">{t("usage.cycle.table.name")}</th>
                <th scope="col">{t("usage.cycle.table.period")}</th>
                <th scope="col" className="usage-num">
                  {t("usage.cycle.table.tokens")}
                </th>
                <th scope="col" className="usage-num">
                  {t("usage.cycle.table.effective")}
                </th>
                <th scope="col">{t("usage.cycle.table.usage")}</th>
                <th scope="col">{t("usage.cycle.table.reset")}</th>
                <th scope="col" className="quota-col-actions">
                  {t("usage.cycle.table.actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {cycles.map((record) => {
                const countdown = formatResetCountdown(
                  record.periodEndMs,
                  nowMs,
                  locale,
                );
                const name = recordDisplayName(record);
                const sub = subscriptions.find(
                  (item) => item.id === record.subscriptionId,
                );
                const live = sub
                  ? pickLiveQuotaItem(
                      sub,
                      liveUsage,
                      cycleWindowHours(
                        record.periodEndMs - record.periodStartMs,
                        record.cycleLabel ?? "",
                      ),
                      {
                        hintText: cycleMatchHintText(record),
                        preferredResetsAt: record.periodEndMs,
                      },
                    )
                  : null;
                const liveDiffers =
                  live !== null &&
                  Math.round(live.percent * 10) !==
                    Math.round((record.usedPercent ?? -1) * 10);
                const isSyncingRow = Boolean(
                  syncingAll || syncingCycleIds?.has(record.id),
                );
                const reminder = isCycleNearResetAndStale(record, nowMs);
                return (
                  <tr key={record.id} data-testid="current-cycle-row">
                    <CycleIdentityCells
                      record={record}
                      subscriptions={subscriptions}
                    />
                    <TokensCell record={record} />
                    <EffectiveCell record={record} />
                    <td>
                      <QuotaUsageDonut percent={record.usedPercent} />
                    </td>
                    <td className="quota-cell-reset">
                      <span className="quota-reset-main">
                        {t("usage.cycle.reset.at", {
                          time: formatCycleDateTime(record.periodEndMs),
                        })}
                      </span>
                      <span
                        className="quota-reset-sub"
                        data-expired={countdown.expired || undefined}
                      >
                        {countdown.text}
                      </span>
                      {reminder && (
                        <span
                          className="quota-reset-reminder"
                          data-kind={reminder}
                        >
                          <Clock size={11} aria-hidden="true" />
                          <span>
                            {t(
                              reminder === "expired"
                                ? "usage.cycle.reminder.expired"
                                : "usage.cycle.reminder.soon",
                            )}
                          </span>
                        </span>
                      )}
                    </td>
                    <td className="quota-col-actions">
                      <div className="quota-row-actions">
                        {sub && (
                          <IconButton
                            disabled={isSyncingRow}
                            label={
                              liveDiffers && live
                                ? t("usage.cycle.action.syncCycleWithLive", {
                                    percent: formatNumber(
                                      Math.round(live.percent * 10) / 10,
                                      { maximumFractionDigits: 1 },
                                      locale,
                                    ),
                                    name,
                                  })
                                : t("usage.cycle.action.syncCycle", { name })
                            }
                            onClick={() => onSyncCycle(record)}
                          >
                            <RefreshCw
                              size={13}
                              className={
                                isSyncingRow ? "account-quota-spin" : undefined
                              }
                              aria-hidden="true"
                            />
                          </IconButton>
                        )}
                        <IconButton
                          label={t("usage.cycle.action.edit", { name })}
                          onClick={() => onEditCycle(record)}
                        >
                          <Pencil size={13} aria-hidden="true" />
                        </IconButton>
                        <IconButton
                          label={t("usage.cycle.action.archive", { name })}
                          onClick={() => onArchiveCycle(record)}
                        >
                          <Archive size={13} aria-hidden="true" />
                        </IconButton>
                        <IconButton
                          label={t("usage.cycle.action.delete", { name })}
                          onClick={() => onDeleteCycle(record)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </IconButton>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export interface HistoryCyclesSectionProps {
  cycles: readonly UsageCycleRecord[];
  subscriptions: readonly UsageSubscription[];
  gaps?: readonly CycleGapSuggestion[];
  onBackfillGap?: (gap: CycleGapSuggestion) => void;
  onAddHistory: () => void;
  onEditCycle: (record: UsageCycleRecord) => void;
  onDeleteCycle: (record: UsageCycleRecord) => void;
}

const UNLINKED = "__unlinked__";

function gapCandidateSignature(gaps: readonly CycleGapSuggestion[]): string {
  return gaps
    .map((gap) => `${gap.key}:${gap.draft.periodStartMs}:${gap.estimateEndMs}`)
    .join("|");
}

/** "Cycle history" block with subscription/reason filters, table, and pagination. */
export function HistoryCyclesSection({
  cycles,
  subscriptions,
  gaps = [],
  onBackfillGap,
  onAddHistory,
  onEditCycle,
  onDeleteCycle,
}: HistoryCyclesSectionProps) {
  const { locale, t } = useI18n();
  const [subFilter, setSubFilter] = useState("");
  const [reasonFilter, setReasonFilter] = useState("");
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZE_OPTIONS[0]);
  const [page, setPage] = useState(1);
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(
    () => new Set(loadDismissedCycleGapKeys()),
  );
  const [verifiedState, setVerifiedState] = useState<{
    signature: string;
    gaps: VerifiedCycleGap[];
  }>({ signature: "", gaps: [] });

  const candidateSignature = useMemo(() => gapCandidateSignature(gaps), [gaps]);
  const gapsRef = useRef(gaps);
  gapsRef.current = gaps;

  useEffect(() => {
    const currentGaps = gapsRef.current;
    if (currentGaps.length === 0) {
      setVerifiedState((prev) =>
        prev.signature === "" && prev.gaps.length === 0
          ? prev
          : { signature: "", gaps: [] },
      );
      return;
    }
    let cancelled = false;
    const { estimateCycleTokens, observedCycleQuota } =
      useUsageAnalyticsStore.getState();
    void verifyCycleGaps(currentGaps, {
      estimateCycleTokens,
      observedCycleQuota,
    })
      .then((verified) => {
        if (cancelled) return;
        setVerifiedState({ signature: candidateSignature, gaps: verified });
      })
      .catch(() => {
        if (cancelled) return;
        setVerifiedState({
          signature: candidateSignature,
          gaps: currentGaps.map((gap) => ({
            ...gap,
            evidence: {
              totalTokens: 0,
              turnCount: 0,
              observedUsedPercent: null,
            },
            verificationFailed: true,
          })),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [candidateSignature]);

  const verifiedGaps =
    candidateSignature !== "" && verifiedState.signature === candidateSignature
      ? verifiedState.gaps
      : [];
  const visibleGaps = verifiedGaps.filter((gap) => !dismissedKeys.has(gap.key));
  const dismissedVerifiedCount = verifiedGaps.length - visibleGaps.length;

  function handleDismissGap(key: string) {
    setDismissedKeys(new Set(dismissCycleGap(key)));
  }

  function handleRestoreDismissedGaps() {
    setDismissedKeys(new Set(clearDismissedCycleGapKeys()));
  }

  const filtered = useMemo(
    () =>
      cycles.filter((record) => {
        if (subFilter === UNLINKED) {
          if (record.subscriptionId) return false;
        } else if (subFilter && record.subscriptionId !== subFilter) {
          return false;
        }
        if (reasonFilter && record.status !== reasonFilter) return false;
        return true;
      }),
    [cycles, subFilter, reasonFilter],
  );

  const view = paginate(filtered, page, pageSize);

  useEffect(() => {
    if (view.page !== page) setPage(view.page);
  }, [view.page, page]);

  return (
    <section className="usage-section">
      <div className="usage-section-head">
        <div>
          <h2>{t("usage.cycle.section.history")}</h2>
          <p>{t("usage.cycle.section.historyHint")}</p>
        </div>
        <div className="quota-history-tools">
          {dismissedVerifiedCount > 0 && (
            <Button
              variant="ghost"
              className="quota-gap-restore"
              onClick={handleRestoreDismissedGaps}
            >
              {t("usage.cycle.gap.restore", {
                count: dismissedVerifiedCount,
              })}
            </Button>
          )}
          <Select
            label={t("usage.cycle.filter.subscription")}
            value={subFilter || "__all__"}
            onValueChange={(value) => {
              setSubFilter(value === "__all__" ? "" : value);
              setPage(1);
            }}
            options={[
              {
                value: "__all__",
                label: t("usage.cycle.filter.allSubscriptions"),
              },
              ...subscriptions.map((sub) => ({
                value: sub.id,
                label: sub.name,
              })),
              { value: UNLINKED, label: t("usage.cycle.filter.unlinked") },
            ]}
          />
          <Select
            label={t("usage.cycle.filter.reason")}
            value={reasonFilter || "__all__"}
            onValueChange={(value) => {
              setReasonFilter(value === "__all__" ? "" : value);
              setPage(1);
            }}
            options={[
              { value: "__all__", label: t("usage.cycle.filter.allReasons") },
              ...REASON_FILTERS.map((reason) => ({
                value: reason,
                label: t(`usage.cycle.status.${reason}`),
              })),
            ]}
          />
          <Button onClick={onAddHistory}>
            <Plus size={13} aria-hidden="true" />
            <span>{t("usage.cycle.action.addHistory")}</span>
          </Button>
        </div>
      </div>

      {visibleGaps.length > 0 && onBackfillGap && (
        <section
          className="quota-gap-banner quota-cycle-gap-banner"
          aria-label={t("usage.cycle.gap.title", {
            count: visibleGaps.length,
          })}
        >
          <div className="quota-gap-banner-head">
            <AlertCircle size={14} aria-hidden="true" />
            <div>
              <strong>
                {t("usage.cycle.gap.title", { count: visibleGaps.length })}
              </strong>
              <p>{t("usage.cycle.gap.desc")}</p>
            </div>
          </div>
          <ul className="quota-gap-list">
            {visibleGaps.map((gap) => {
              const { totalTokens, turnCount, observedUsedPercent } =
                gap.evidence;
              const hasTokens = totalTokens > 0;
              const hasTurns = turnCount > 0;
              const tokensText = formatTokens(totalTokens);
              const turnsText = formatNumber(turnCount, undefined, locale);
              const localSummary =
                hasTokens && hasTurns
                  ? t("usage.cycle.gap.evidence.local", {
                      tokens: tokensText,
                      turns: turnsText,
                    })
                  : hasTokens
                    ? t("usage.cycle.gap.evidence.tokensOnly", {
                        tokens: tokensText,
                      })
                    : hasTurns
                      ? t("usage.cycle.gap.evidence.turnsOnly", {
                          turns: turnsText,
                        })
                      : null;
              const observedSummary =
                observedUsedPercent !== null
                  ? t("usage.cycle.gap.evidence.observed", {
                      percent: formatNumber(
                        observedUsedPercent,
                        { maximumFractionDigits: 1 },
                        locale,
                      ),
                    })
                  : null;
              const evidenceParts: Array<{ kind: string; text: string }> = [];
              if (localSummary) {
                evidenceParts.push({ kind: "local", text: localSummary });
              }
              if (observedSummary) {
                evidenceParts.push({ kind: "observed", text: observedSummary });
              }
              return (
                <li
                  key={gap.key}
                  className="quota-gap-item quota-cycle-gap-item"
                  data-testid="cycle-gap-item"
                >
                  <div className="quota-gap-item-body">
                    <div className="quota-gap-item-info">
                      <ProviderDot
                        provider={gap.subscription.providers[0] ?? "acp:custom"}
                      />
                      <span className="quota-gap-item-name">
                        {gap.draft.providerLabel}
                        {gap.draft.accountLabel
                          ? ` · ${gap.draft.accountLabel}`
                          : ""}
                      </span>
                      <span className="quota-cell-period">
                        <span>
                          {formatCycleDateTime(gap.draft.periodStartMs)}
                        </span>
                        <ArrowRight size={11} aria-hidden="true" />
                        <span>{formatCycleDateTime(gap.estimateEndMs)}</span>
                      </span>
                      <ReasonBadge status={gap.draft.status} />
                    </div>
                    {(evidenceParts.length > 0 || gap.verificationFailed) && (
                      <div className="quota-gap-evidence-row">
                        {evidenceParts.map((part) => (
                          <span
                            key={`${gap.key}-evidence-${part.kind}`}
                            className="quota-gap-evidence"
                          >
                            {part.text}
                          </span>
                        ))}
                        {gap.verificationFailed &&
                          evidenceParts.length === 0 && (
                            <span className="quota-gap-evidence quota-gap-evidence--fallback">
                              {t("usage.cycle.gap.evidence.unverified")}
                            </span>
                          )}
                      </div>
                    )}
                  </div>
                  <div className="quota-gap-actions">
                    <Button onClick={() => onBackfillGap(gap)}>
                      {t("usage.cycle.gap.backfill")}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => handleDismissGap(gap.key)}
                    >
                      {t("usage.cycle.gap.dismiss")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className="usage-panel-card usage-table-scroll">
        {filtered.length === 0 ? (
          <div className="usage-table-empty">
            {t("usage.cycle.empty.history")}
          </div>
        ) : (
          <table
            className="usage-table quota-table"
            aria-label={t("usage.cycle.tableAria.history")}
          >
            <thead>
              <tr>
                <th scope="col">{t("usage.cycle.table.provider")}</th>
                <th scope="col">{t("usage.cycle.table.account")}</th>
                <th scope="col">{t("usage.cycle.table.name")}</th>
                <th scope="col">{t("usage.cycle.table.period")}</th>
                <th scope="col" className="usage-num">
                  {t("usage.cycle.table.tokens")}
                </th>
                <th scope="col" className="usage-num">
                  {t("usage.cycle.table.effective")}
                </th>
                <th scope="col">{t("usage.cycle.table.usage")}</th>
                <th scope="col">{t("usage.cycle.table.endedAt")}</th>
                <th scope="col">{t("usage.cycle.table.reason")}</th>
                <th scope="col" className="quota-col-actions">
                  {t("usage.cycle.table.actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {view.rows.map((record) => {
                const name = recordDisplayName(record);
                return (
                  <tr key={record.id} data-testid="history-cycle-row">
                    <CycleIdentityCells
                      record={record}
                      subscriptions={subscriptions}
                    />
                    <TokensCell record={record} />
                    <EffectiveCell record={record} />
                    <td>
                      <QuotaUsageDonut percent={record.usedPercent} />
                    </td>
                    <td className="quota-cell-period">
                      {record.endedAtMs
                        ? formatCycleDateTime(record.endedAtMs)
                        : "—"}
                    </td>
                    <td>
                      <ReasonBadge status={record.status} />
                    </td>
                    <td className="quota-col-actions">
                      <div className="quota-row-actions">
                        <IconButton
                          label={t("usage.cycle.action.edit", { name })}
                          onClick={() => onEditCycle(record)}
                        >
                          <Pencil size={13} aria-hidden="true" />
                        </IconButton>
                        <IconButton
                          label={t("usage.cycle.action.delete", { name })}
                          onClick={() => onDeleteCycle(record)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </IconButton>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {filtered.length > 0 && (
          <nav
            className="quota-pagination"
            aria-label={t("usage.cycle.section.history")}
          >
            <span className="quota-pagination-summary">
              {t("usage.cycle.page.summary", {
                page: view.page,
                pages: view.pages,
                from: view.from,
                to: view.to,
                total: formatNumber(filtered.length, undefined, locale),
              })}
            </span>
            <div className="quota-pagination-controls">
              <Select
                label={t("usage.cycle.page.size")}
                value={String(pageSize)}
                onValueChange={(value) => {
                  setPageSize(Number(value));
                  setPage(1);
                }}
                options={PAGE_SIZE_OPTIONS.map((size) => ({
                  value: String(size),
                  label: t("usage.cycle.page.sizeOption", { count: size }),
                }))}
              />
              <IconButton
                label={t("usage.cycle.page.first")}
                disabled={view.page <= 1}
                onClick={() => setPage(1)}
              >
                <ChevronsLeft size={14} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={t("usage.cycle.page.prev")}
                disabled={view.page <= 1}
                onClick={() => setPage(view.page - 1)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={t("usage.cycle.page.next")}
                disabled={view.page >= view.pages}
                onClick={() => setPage(view.page + 1)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={t("usage.cycle.page.last")}
                disabled={view.page >= view.pages}
                onClick={() => setPage(view.pages)}
              >
                <ChevronsRight size={14} aria-hidden="true" />
              </IconButton>
            </div>
          </nav>
        )}
      </div>
    </section>
  );
}

export interface ArchiveCycleDialogProps {
  open: boolean;
  record: UsageCycleRecord | null;
  saving?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (
    reason: Exclude<UsageCycleStatus, "active" | "manual">,
    openNext: boolean,
  ) => Promise<void>;
}

/** Small dialog that asks why a current cycle ended and whether to open the next one. */
export function ArchiveCycleDialog({
  open,
  record,
  saving = false,
  onOpenChange,
  onConfirm,
}: ArchiveCycleDialogProps) {
  const { t } = useI18n();
  const [reason, setReason] =
    useState<(typeof ARCHIVE_CHOICES)[number]>("naturalRefresh");
  const [openNext, setOpenNext] = useState(true);

  useEffect(() => {
    if (!open) return;
    setReason("naturalRefresh");
    setOpenNext(true);
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content className="usage-sub-dialog quota-archive-dialog">
        <div className="usage-sub-dialog-header">
          <div>
            <Dialog.Title className="usage-sub-dialog-title">
              {t("usage.cycle.archive.title")}
            </Dialog.Title>
            <Dialog.Description className="usage-sub-dialog-desc">
              {t("usage.cycle.archive.desc", {
                name: record ? recordDisplayName(record) : "",
              })}
            </Dialog.Description>
          </div>
          <IconButton
            label={t("common.close")}
            onClick={() => onOpenChange(false)}
          >
            <X size={15} aria-hidden="true" />
          </IconButton>
        </div>
        <div className="usage-sub-form">
          <fieldset className="usage-sub-fieldset quota-archive-reasons">
            <legend>{t("usage.cycle.archive.reason")}</legend>
            {ARCHIVE_CHOICES.map((choice) => (
              <label key={choice} className="quota-archive-choice">
                <input
                  type="radio"
                  name="quota-archive-reason"
                  value={choice}
                  checked={reason === choice}
                  onChange={() => setReason(choice)}
                />
                <ReasonBadge status={choice} />
              </label>
            ))}
          </fieldset>
          <label className="quota-archive-next">
            <input
              type="checkbox"
              checked={openNext}
              onChange={(event) => setOpenNext(event.target.checked)}
            />
            <span>{t("usage.cycle.archive.openNext")}</span>
          </label>
          <div className="usage-sub-dialog-footer">
            <Button onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={saving || !record}
              onClick={() => void onConfirm(reason, openNext)}
            >
              {t("usage.cycle.archive.confirm")}
            </Button>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
