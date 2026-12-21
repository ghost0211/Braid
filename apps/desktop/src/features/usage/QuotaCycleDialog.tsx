import type {
  ProviderUsage,
  UsageCycleObservedQuota,
  UsageCycleRecord,
  UsageCycleStatus,
  UsageCycleTokenEstimateQuery,
  UsageSubscription,
  UsageTotals,
} from "@braid/protocol-ts";
import { AlertTriangle, RefreshCw, Sparkles, X } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Button,
  Dialog,
  IconButton,
  Input,
  Select,
  Textarea,
} from "../../components/ui";
import { formatNumber, useI18n } from "../../i18n";
import { QuotaUsageDonut } from "./QuotaUsageDonut";
import { detectCycleRollover } from "./quota-cycle-rollover";
import {
  cycleWindowHours,
  effectiveTokensFromTotals,
  formatCycleDateTime,
  formatTokensFull,
  fromDatetimeLocalValue,
  MS_PER_DAY,
  MS_PER_HOUR,
  parseTokenInput,
  toDatetimeLocalValue,
} from "./quota-cycle-utils";
import {
  applyCycleTokenEstimate,
  cycleMatchHintText,
  cycleShortLabel,
  findLiveQuotaCandidates,
  type LiveQuotaCandidate,
  pickLiveQuotaItem,
  resolveLiveCycleWindow,
  subscriptionProviderLabel,
} from "./usage-shared";

const STATUS_ORDER: readonly UsageCycleStatus[] = [
  "active",
  "naturalRefresh",
  "earlyReset",
  "subscriptionEnded",
  "manual",
];

export interface QuotaCycleDialogProps {
  open: boolean;
  /** Existing record being edited, or `null` when creating. */
  editing: UsageCycleRecord | null;
  /** Prefilled values for a new record (ignored while editing). */
  draft?: UsageCycleRecord | null;
  /** Creates a closed record (history back-fill) instead of a current cycle. */
  historyMode?: boolean;
  /** Automatically fills tokens & observed quota from local logs when opened (e.g. gap backfill). */
  autoFillOnOpen?: boolean;
  subscriptions: readonly UsageSubscription[];
  liveUsage: Record<string, ProviderUsage | null>;
  saving?: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (record: UsageCycleRecord) => Promise<void>;
  onEstimate: (query: UsageCycleTokenEstimateQuery) => Promise<UsageTotals>;
  onObservedQuota?: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageCycleObservedQuota | null>;
  onRefreshLive?: (
    sub: UsageSubscription,
  ) => Promise<Record<string, ProviderUsage | null>>;
  onSyncRollover?: (record: UsageCycleRecord) => Promise<void>;
}

interface Breakdown {
  input: number | null;
  cached: number | null;
  output: number | null;
}

const EMPTY_BREAKDOWN: Breakdown = { input: null, cached: null, output: null };

function optionalNumberText(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/** Dialog for recording or editing one quota cycle (current or historical). */
export function QuotaCycleDialog({
  open,
  editing,
  draft = null,
  historyMode = false,
  autoFillOnOpen = false,
  subscriptions,
  liveUsage,
  saving = false,
  onOpenChange,
  onSave,
  onEstimate,
  onObservedQuota,
  onRefreshLive,
  onSyncRollover,
}: QuotaCycleDialogProps) {
  const { locale, t } = useI18n();

  const [subscriptionId, setSubscriptionId] = useState("");
  const [provider, setProvider] = useState("");
  const [account, setAccount] = useState("");
  const [cycleLabel, setCycleLabel] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [percent, setPercent] = useState("");
  const [tokensTotal, setTokensTotal] = useState("");
  const [tokensEffective, setTokensEffective] = useState("");
  const [breakdown, setBreakdown] = useState<Breakdown>(EMPTY_BREAKDOWN);
  const [status, setStatus] = useState<UsageCycleStatus>("active");
  const [endedAt, setEndedAt] = useState("");
  const [note, setNote] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [observedNote, setObservedNote] = useState<string | null>(null);
  const [rolloverWarning, setRolloverWarning] = useState<{
    startMs: number;
    endMs: number;
    percent: number;
  } | null>(null);
  const [filling, setFilling] = useState(false);
  const [autoFetching, setAutoFetching] = useState(false);
  const [rollingOver, setRollingOver] = useState(false);
  const didAutoFillRef = useRef(false);

  useEffect(() => {
    if (!open) {
      didAutoFillRef.current = false;
      return;
    }
    const now = Date.now();
    const source = editing ?? draft;
    setFormError(null);
    setObservedNote(null);
    setRolloverWarning(null);
    setFilling(false);
    setAutoFetching(false);
    setRollingOver(false);
    didAutoFillRef.current = false;
    setSubscriptionId(source?.subscriptionId ?? "");
    setProvider(source?.providerLabel ?? "");
    setAccount(source?.accountLabel ?? "");
    setCycleLabel(source?.cycleLabel ?? "");
    setStart(toDatetimeLocalValue(source?.periodStartMs ?? now));
    setEnd(toDatetimeLocalValue(source?.periodEndMs ?? now + 5 * MS_PER_HOUR));
    setPercent(optionalNumberText(source?.usedPercent));
    setTokensTotal(
      source && source.tokensTotal > 0 ? String(source.tokensTotal) : "",
    );
    setTokensEffective(optionalNumberText(source?.tokensEffective));
    setBreakdown({
      input: source?.tokensInput ?? null,
      cached: source?.tokensCached ?? null,
      output: source?.tokensOutput ?? null,
    });
    const initialStatus: UsageCycleStatus =
      source?.status ?? (historyMode ? "manual" : "active");
    setStatus(initialStatus);
    setEndedAt(
      source?.endedAtMs
        ? toDatetimeLocalValue(source.endedAtMs)
        : initialStatus === "active"
          ? ""
          : toDatetimeLocalValue(Math.min(now, source?.periodEndMs ?? now)),
    );
    setNote(source?.note ?? "");
  }, [open, editing, draft, historyMode]);

  const linkedSub = useMemo(
    () => subscriptions.find((sub) => sub.id === subscriptionId) ?? null,
    [subscriptions, subscriptionId],
  );
  const startMs = fromDatetimeLocalValue(start);
  const endMs = fromDatetimeLocalValue(end);
  const periodValid = startMs !== null && endMs !== null && endMs >= startMs;
  const windowHours = periodValid
    ? cycleWindowHours(endMs - startMs, cycleLabel)
    : null;
  const matchHintText = cycleMatchHintText({
    providerLabel: provider,
    cycleLabel,
    note,
  });
  const liveCandidates =
    linkedSub && periodValid && status === "active"
      ? findLiveQuotaCandidates(linkedSub, liveUsage, windowHours, {
          hintText: matchHintText,
          preferredResetsAt: endMs,
        })
      : [];
  const canFill = Boolean(linkedSub) && periodValid;

  const parsedPercent = percent.trim() === "" ? null : Number(percent);
  const previewPercent =
    parsedPercent !== null && Number.isFinite(parsedPercent)
      ? Math.min(100, Math.max(0, parsedPercent))
      : null;
  const parsedTotal = parseTokenInput(tokensTotal);
  const parsedEffective = parseTokenInput(tokensEffective);

  function handleSubscriptionChange(nextId: string) {
    setSubscriptionId(nextId);
    const sub = subscriptions.find((item) => item.id === nextId);
    if (!sub) return;
    setProvider(subscriptionProviderLabel(sub));
    setAccount(sub.accountLabel ?? "");
    setCycleLabel(cycleShortLabel(sub, locale));
    if (!editing && !historyMode) {
      const now = Date.now();
      const span =
        sub.billingCycle === "customHours"
          ? (sub.customCycleHours ?? 5) * MS_PER_HOUR
          : sub.billingCycle === "weekly"
            ? 7 * MS_PER_DAY
            : sub.billingCycle === "customDays"
              ? (sub.customCycleDays ?? 30) * MS_PER_DAY
              : 30 * MS_PER_DAY;
      setStart(toDatetimeLocalValue(now));
      setEnd(toDatetimeLocalValue(now + span));
    }
  }

  function applySpan(spanMs: number) {
    const base = startMs ?? Date.now();
    setEnd(toDatetimeLocalValue(base + spanMs));
  }

  function handleStatusChange(next: UsageCycleStatus) {
    setStatus(next);
    if (next !== "active" && !endedAt) {
      setEndedAt(
        toDatetimeLocalValue(Math.min(Date.now(), endMs ?? Date.now())),
      );
    }
  }

  const handleFillTokens = useCallback(async () => {
    if (!linkedSub || startMs === null || endMs === null) return;
    setFilling(true);
    setFormError(null);
    setObservedNote(null);
    const closedMs =
      status !== "active" ? fromDatetimeLocalValue(endedAt) : null;
    const queryEndMs =
      closedMs !== null && closedMs >= startMs
        ? Math.min(endMs, closedMs)
        : endMs;
    try {
      const [totals, observed] = await Promise.all([
        onEstimate({
          subscriptionId: linkedSub.id,
          fromMs: startMs,
          toMs: queryEndMs,
          includeExternalLogs: true,
        }),
        status !== "active" && onObservedQuota
          ? onObservedQuota({
              subscriptionId: linkedSub.id,
              fromMs: startMs,
              toMs: queryEndMs,
              includeExternalLogs: true,
              windowHours,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      setTokensTotal(String(totals.totalTokens));
      setTokensEffective(String(effectiveTokensFromTotals(totals)));
      setBreakdown({
        input: totals.inputTokens,
        cached: totals.cachedTokens,
        output: totals.outputTokens,
      });
      if (observed) {
        const rounded = Math.round(observed.usedPercent * 10) / 10;
        setPercent((current) =>
          current.trim() === "" ? String(rounded) : current,
        );
        setObservedNote(
          t("usage.cycle.dialog.observedRecovered", {
            percent: formatNumber(
              rounded,
              { maximumFractionDigits: 1 },
              locale,
            ),
            time: formatCycleDateTime(observed.observedAtMs),
          }),
        );
      }
    } catch (err) {
      setFormError(
        t("usage.cycle.dialog.fillFailed", {
          error:
            err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err),
        }),
      );
    } finally {
      setFilling(false);
    }
  }, [
    linkedSub,
    startMs,
    endMs,
    status,
    endedAt,
    windowHours,
    onEstimate,
    onObservedQuota,
    locale,
    t,
  ]);

  useEffect(() => {
    if (!open || !autoFillOnOpen || didAutoFillRef.current) return;
    if (!linkedSub || startMs === null || endMs === null || endMs < startMs) {
      return;
    }
    didAutoFillRef.current = true;
    void handleFillTokens();
  }, [open, autoFillOnOpen, linkedSub, startMs, endMs, handleFillTokens]);

  function handleApplyLive(candidate: LiveQuotaCandidate) {
    setPercent(String(Math.round(candidate.percent * 10) / 10));
    if (startMs !== null && endMs !== null) {
      const nextWindow = resolveLiveCycleWindow(
        candidate,
        windowHours,
        startMs,
        endMs,
      );
      if (nextWindow.startMs !== startMs || nextWindow.endMs !== endMs) {
        setStart(toDatetimeLocalValue(nextWindow.startMs));
        setEnd(toDatetimeLocalValue(nextWindow.endMs));
      }
    }
  }

  async function handleAutoFetchAll() {
    if (!linkedSub || startMs === null || endMs === null) return;
    setAutoFetching(true);
    setFormError(null);
    setRolloverWarning(null);
    try {
      let latestUsage = liveUsage;
      if (onRefreshLive) {
        try {
          latestUsage = await onRefreshLive(linkedSub);
        } catch {
          // Keep current live snapshot if provider CLI fails; local log estimate still runs below.
        }
      }

      const matched = pickLiveQuotaItem(linkedSub, latestUsage, windowHours, {
        hintText: matchHintText,
        preferredResetsAt: endMs,
      });

      if (matched && editing?.status === "active") {
        const rollover = detectCycleRollover(
          {
            periodStartMs: editing.periodStartMs,
            periodEndMs: editing.periodEndMs,
            usedPercent: editing.usedPercent ?? null,
            tokensTotal: editing.tokensTotal,
            cycleLabel: editing.cycleLabel,
          },
          matched,
          windowHours,
        );
        if (rollover) {
          setRolloverWarning({
            startMs: rollover.nextWindow.startMs,
            endMs: rollover.nextWindow.endMs,
            percent: Math.round(matched.percent * 10) / 10,
          });
          return;
        }
      }

      let nextStartMs = startMs;
      let nextEndMs = endMs;
      if (matched) {
        setPercent(String(Math.round(matched.percent * 10) / 10));
        const resolved = resolveLiveCycleWindow(
          matched,
          windowHours,
          startMs,
          endMs,
        );
        nextStartMs = resolved.startMs;
        nextEndMs = resolved.endMs;
        if (nextStartMs !== startMs || nextEndMs !== endMs) {
          setStart(toDatetimeLocalValue(nextStartMs));
          setEnd(toDatetimeLocalValue(nextEndMs));
        }
      }

      const totals = await onEstimate({
        subscriptionId: linkedSub.id,
        fromMs: nextStartMs,
        toMs: nextEndMs,
        includeExternalLogs: true,
      });
      const merged = applyCycleTokenEstimate(
        {
          periodStartMs: startMs,
          periodEndMs: endMs,
          tokensTotal: parsedTotal ?? 0,
          tokensEffective: parsedEffective,
          tokensInput: breakdown.input,
          tokensCached: breakdown.cached,
          tokensOutput: breakdown.output,
        },
        { startMs: nextStartMs, endMs: nextEndMs },
        totals,
      );
      setTokensTotal(String(merged.tokensTotal));
      setTokensEffective(optionalNumberText(merged.tokensEffective));
      setBreakdown({
        input: merged.tokensInput,
        cached: merged.tokensCached,
        output: merged.tokensOutput,
      });
    } catch (err) {
      setFormError(
        t("usage.cycle.dialog.fillFailed", {
          error:
            err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err),
        }),
      );
    } finally {
      setAutoFetching(false);
    }
  }

  async function handleConfirmRollover() {
    if (!editing || !onSyncRollover) return;
    setRollingOver(true);
    try {
      await onSyncRollover(editing);
      onOpenChange(false);
    } finally {
      setRollingOver(false);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedProvider = provider.trim();
    if (!trimmedProvider) {
      setFormError(t("usage.cycle.dialog.validationProvider"));
      return;
    }
    if (startMs === null || endMs === null || endMs < startMs) {
      setFormError(t("usage.cycle.dialog.validationPeriod"));
      return;
    }
    if (
      parsedPercent !== null &&
      (!Number.isFinite(parsedPercent) ||
        parsedPercent < 0 ||
        parsedPercent > 100)
    ) {
      setFormError(t("usage.cycle.dialog.validationPercent"));
      return;
    }
    if (
      (tokensTotal.trim() !== "" && parsedTotal === null) ||
      (tokensEffective.trim() !== "" && parsedEffective === null)
    ) {
      setFormError(t("usage.cycle.dialog.tokenInvalid"));
      return;
    }

    const closedAtMs =
      status === "active" ? null : fromDatetimeLocalValue(endedAt);
    const payload: UsageCycleRecord = {
      id: editing?.id ?? "",
      subscriptionId: subscriptionId || null,
      providerLabel: trimmedProvider,
      accountLabel: account.trim() || null,
      cycleLabel: cycleLabel.trim(),
      periodStartMs: startMs,
      periodEndMs: endMs,
      usedPercent: parsedPercent,
      tokensTotal: parsedTotal ?? 0,
      tokensEffective: parsedEffective,
      tokensInput: breakdown.input,
      tokensCached: breakdown.cached,
      tokensOutput: breakdown.output,
      status,
      endedAtMs: closedAtMs,
      note: note.trim() || null,
      createdAt: editing?.createdAt ?? 0,
      updatedAt: editing?.updatedAt ?? 0,
    };
    try {
      setFormError(null);
      await onSave(payload);
      onOpenChange(false);
    } catch (err) {
      setFormError(
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : t("common.operationFailedRetry"),
      );
    }
  }

  const title = editing
    ? t("usage.cycle.dialog.editTitle")
    : historyMode
      ? t("usage.cycle.dialog.addHistoryTitle")
      : t("usage.cycle.dialog.addTitle");

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content className="usage-sub-dialog quota-cycle-dialog">
        <div className="usage-sub-dialog-header">
          <div>
            <Dialog.Title className="usage-sub-dialog-title">
              {title}
            </Dialog.Title>
            <Dialog.Description className="usage-sub-dialog-desc">
              {t("usage.cycle.dialog.desc")}
            </Dialog.Description>
          </div>
          <IconButton
            label={t("common.close")}
            onClick={() => onOpenChange(false)}
          >
            <X size={15} aria-hidden="true" />
          </IconButton>
        </div>

        <form className="usage-sub-form" noValidate onSubmit={handleSubmit}>
          <div className="usage-sub-field">
            <span className="usage-sub-field-label">
              {t("usage.cycle.dialog.subscription")}
            </span>
            <Select
              label={t("usage.cycle.dialog.subscription")}
              value={subscriptionId || "__none__"}
              onValueChange={(value) =>
                handleSubscriptionChange(value === "__none__" ? "" : value)
              }
              options={[
                {
                  value: "__none__",
                  label: t("usage.cycle.dialog.noSubscription"),
                },
                ...subscriptions.map((sub) => ({
                  value: sub.id,
                  label: sub.name,
                })),
              ]}
            />
          </div>

          {status === "active" && (
            <>
              <div className="quota-cycle-autofetch-row">
                <Button
                  disabled={!canFill || autoFetching || filling || rollingOver}
                  onClick={() => void handleAutoFetchAll()}
                >
                  <RefreshCw
                    size={13}
                    className={autoFetching ? "account-quota-spin" : undefined}
                    aria-hidden="true"
                  />
                  <span>
                    {autoFetching
                      ? t("usage.cycle.dialog.autoFetching")
                      : t("usage.cycle.dialog.autoFetchAll")}
                  </span>
                </Button>
                <span className="quota-cycle-hint">
                  {canFill
                    ? t("usage.cycle.dialog.autoFetchHint")
                    : t("usage.cycle.dialog.fillDisabledHint")}
                </span>
              </div>
              {rolloverWarning && (
                <div className="quota-rollover-warning" role="status">
                  <div className="quota-rollover-warning-body">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>
                      {t("usage.cycle.dialog.rolloverDetected", {
                        start: formatCycleDateTime(rolloverWarning.startMs),
                        end: formatCycleDateTime(rolloverWarning.endMs),
                        percent: formatNumber(
                          rolloverWarning.percent,
                          { maximumFractionDigits: 1 },
                          locale,
                        ),
                      })}
                    </span>
                  </div>
                  {editing && onSyncRollover && (
                    <Button
                      variant="primary"
                      disabled={rollingOver}
                      onClick={() => void handleConfirmRollover()}
                    >
                      {t("usage.cycle.dialog.rolloverArchiveNow")}
                    </Button>
                  )}
                </div>
              )}
            </>
          )}

          <div className="usage-sub-grid-2">
            <div className="usage-sub-field">
              <label
                htmlFor="quota-cycle-provider"
                className="usage-sub-field-label"
              >
                {t("usage.cycle.dialog.provider")}
              </label>
              <Input
                id="quota-cycle-provider"
                value={provider}
                placeholder={t("usage.cycle.dialog.providerPlaceholder")}
                onChange={(event) => setProvider(event.target.value)}
              />
            </div>
            <div className="usage-sub-field">
              <label
                htmlFor="quota-cycle-account"
                className="usage-sub-field-label"
              >
                {t("usage.cycle.dialog.account")}
              </label>
              <Input
                id="quota-cycle-account"
                value={account}
                placeholder={t("usage.cycle.dialog.accountPlaceholder")}
                onChange={(event) => setAccount(event.target.value)}
              />
            </div>
          </div>

          <div className="usage-sub-field">
            <label htmlFor="quota-cycle-name" className="usage-sub-field-label">
              {t("usage.cycle.dialog.cycleName")}
            </label>
            <div className="quota-cycle-inline">
              <Input
                id="quota-cycle-name"
                value={cycleLabel}
                onChange={(event) => setCycleLabel(event.target.value)}
              />
              {(
                [
                  ["5h", "usage.cycle.dialog.quick5h"],
                  ["week", "usage.cycle.dialog.quickWeek"],
                  ["month", "usage.cycle.dialog.quickMonth"],
                ] as const
              ).map(([key, labelKey]) => (
                <button
                  key={key}
                  type="button"
                  className="usage-preset-chip"
                  onClick={() => setCycleLabel(t(labelKey))}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </div>

          <div className="usage-sub-grid-2">
            <div className="usage-sub-field">
              <label
                htmlFor="quota-cycle-start"
                className="usage-sub-field-label"
              >
                {t("usage.cycle.dialog.start")}
              </label>
              <Input
                id="quota-cycle-start"
                type="datetime-local"
                value={start}
                onChange={(event) => setStart(event.target.value)}
              />
            </div>
            <div className="usage-sub-field">
              <label
                htmlFor="quota-cycle-end"
                className="usage-sub-field-label"
              >
                {t("usage.cycle.dialog.end")}
              </label>
              <Input
                id="quota-cycle-end"
                type="datetime-local"
                value={end}
                onChange={(event) => setEnd(event.target.value)}
              />
            </div>
          </div>
          <div className="quota-cycle-inline">
            <button
              type="button"
              className="usage-preset-chip"
              onClick={() => applySpan(5 * MS_PER_HOUR)}
            >
              {t("usage.cycle.dialog.span5h")}
            </button>
            <button
              type="button"
              className="usage-preset-chip"
              onClick={() => applySpan(7 * MS_PER_DAY)}
            >
              {t("usage.cycle.dialog.span7d")}
            </button>
            <button
              type="button"
              className="usage-preset-chip"
              onClick={() => applySpan(30 * MS_PER_DAY)}
            >
              {t("usage.cycle.dialog.span30d")}
            </button>
          </div>

          <div className="usage-sub-field">
            <label
              htmlFor="quota-cycle-percent"
              className="usage-sub-field-label"
            >
              {t("usage.cycle.dialog.percent")}
            </label>
            <div className="quota-cycle-percent-row">
              <Input
                id="quota-cycle-percent"
                type="number"
                min="0"
                max="100"
                step="0.1"
                value={percent}
                onChange={(event) => setPercent(event.target.value)}
              />
              <QuotaUsageDonut percent={previewPercent} size={44} />
              {liveCandidates.length > 0 && (
                <div className="quota-live-chips">
                  {liveCandidates.map((candidate, index) => {
                    const formattedPercent = formatNumber(
                      Math.round(candidate.percent * 10) / 10,
                      { maximumFractionDigits: 1 },
                      locale,
                    );
                    const chipLabel =
                      liveCandidates.length === 1
                        ? t("usage.cycle.dialog.liveChip", {
                            percent: formattedPercent,
                          })
                        : t("usage.cycle.dialog.liveChipBucket", {
                            bucket: candidate.bucketLabel,
                            percent: formattedPercent,
                          });
                    return (
                      <button
                        key={`${candidate.providerId}:${candidate.label}`}
                        type="button"
                        className={
                          index === 0
                            ? "usage-preset-chip quota-live-chip"
                            : "usage-preset-chip"
                        }
                        title={candidate.label}
                        onClick={() => handleApplyLive(candidate)}
                      >
                        {chipLabel}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="usage-sub-grid-2">
            <div className="usage-sub-field">
              <label
                htmlFor="quota-cycle-tokens"
                className="usage-sub-field-label"
              >
                {t("usage.cycle.dialog.tokensTotal")}
              </label>
              <Input
                id="quota-cycle-tokens"
                inputMode="text"
                value={tokensTotal}
                placeholder="27.88M"
                onChange={(event) => {
                  setTokensTotal(event.target.value);
                  setBreakdown(EMPTY_BREAKDOWN);
                }}
              />
              <span
                className="quota-cycle-hint"
                data-invalid={
                  tokensTotal.trim() !== "" && parsedTotal === null
                    ? true
                    : undefined
                }
              >
                {tokensTotal.trim() === ""
                  ? ""
                  : parsedTotal === null
                    ? t("usage.cycle.dialog.tokenInvalid")
                    : t("usage.cycle.dialog.tokenHint", {
                        value: formatTokensFull(parsedTotal, locale),
                      })}
              </span>
            </div>
            <div className="usage-sub-field">
              <label
                htmlFor="quota-cycle-effective"
                className="usage-sub-field-label"
              >
                {t("usage.cycle.dialog.tokensEffective")}
              </label>
              <Input
                id="quota-cycle-effective"
                inputMode="text"
                value={tokensEffective}
                placeholder="7.72M"
                onChange={(event) => setTokensEffective(event.target.value)}
              />
              <span
                className="quota-cycle-hint"
                data-invalid={
                  tokensEffective.trim() !== "" && parsedEffective === null
                    ? true
                    : undefined
                }
              >
                {tokensEffective.trim() === ""
                  ? ""
                  : parsedEffective === null
                    ? t("usage.cycle.dialog.tokenInvalid")
                    : t("usage.cycle.dialog.tokenHint", {
                        value: formatTokensFull(parsedEffective, locale),
                      })}
              </span>
            </div>
          </div>

          <div className="quota-cycle-fill-row">
            <Button
              disabled={!canFill || filling || autoFetching}
              onClick={() => void handleFillTokens()}
            >
              <Sparkles size={13} aria-hidden="true" />
              <span>
                {filling
                  ? t("usage.cycle.dialog.filling")
                  : t("usage.cycle.dialog.fillTokens")}
              </span>
            </Button>
            {!canFill && (
              <span className="quota-cycle-hint">
                {t("usage.cycle.dialog.fillDisabledHint")}
              </span>
            )}
            {observedNote && (
              <span className="quota-observed-note" role="status">
                {observedNote}
              </span>
            )}
          </div>

          <div className="usage-sub-grid-2">
            <div className="usage-sub-field">
              <span className="usage-sub-field-label">
                {t("usage.cycle.dialog.status")}
              </span>
              <Select
                label={t("usage.cycle.dialog.status")}
                value={status}
                onValueChange={(value) =>
                  handleStatusChange(value as UsageCycleStatus)
                }
                options={STATUS_ORDER.map((value) => ({
                  value,
                  label: t(`usage.cycle.status.${value}`),
                }))}
              />
            </div>
            {status !== "active" && (
              <div className="usage-sub-field">
                <label
                  htmlFor="quota-cycle-ended"
                  className="usage-sub-field-label"
                >
                  {t("usage.cycle.dialog.endedAt")}
                </label>
                <Input
                  id="quota-cycle-ended"
                  type="datetime-local"
                  value={endedAt}
                  onChange={(event) => setEndedAt(event.target.value)}
                />
              </div>
            )}
          </div>

          <div className="usage-sub-field">
            <label htmlFor="quota-cycle-note" className="usage-sub-field-label">
              {t("usage.cycle.dialog.note")}
            </label>
            <Textarea
              id="quota-cycle-note"
              rows={2}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>

          {formError && (
            <div className="usage-sub-error" role="alert">
              {formError}
            </div>
          )}

          <div className="usage-sub-dialog-footer">
            <Button onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
