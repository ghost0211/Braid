import type {
  ProviderUsage,
  UsageCycleObservedQuota,
  UsageCycleRecord,
  UsageCycleTokenEstimateQuery,
  UsageSubscription,
  UsageTotals,
} from "@braid/protocol-ts";
import { type Locale, t as translate } from "../../i18n";
import {
  cycleWindowHours,
  formatCycleDateTime,
  MS_PER_DAY,
  MS_PER_HOUR,
  MS_PER_MINUTE,
} from "./quota-cycle-utils";
import {
  applyCycleTokenEstimate,
  cycleMatchHintText,
  cycleShortLabel,
  type LiveQuotaCandidate,
  pickLiveQuotaItem,
  resolveLiveCycleWindow,
  subscriptionProviderLabel,
} from "./usage-shared";

export type RolloverReason = "naturalRefresh" | "earlyReset";

export interface DetectedCycleRollover {
  reason: RolloverReason;
  archiveEndMs: number;
  nextWindow: { startMs: number; endMs: number };
}

export type CycleReminderKind = "expired" | "soon";

export interface CycleGapSuggestion {
  key: string;
  subscription: UsageSubscription;
  draft: UsageCycleRecord;
  /** End bound used for token & observed-quota estimation (`endedAtMs` for earlyReset, `periodEndMs` for naturalRefresh). */
  estimateEndMs: number;
}

/** Local evidence collected for a candidate cycle gap before surfacing it. */
export interface CycleGapEvidence {
  totalTokens: number;
  turnCount: number;
  observedUsedPercent: number | null;
}

export interface VerifiedCycleGap extends CycleGapSuggestion {
  evidence: CycleGapEvidence;
  /** Set when a local evidence query failed and the candidate was kept conservatively. */
  verificationFailed?: boolean;
}

export interface CycleGapVerificationDeps {
  estimateCycleTokens: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageTotals>;
  observedCycleQuota?: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageCycleObservedQuota | null>;
}

export interface SyncCycleDeps {
  saveCycle: (record: UsageCycleRecord) => Promise<UsageCycleRecord>;
  estimateCycleTokens: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageTotals>;
  observedCycleQuota?: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageCycleObservedQuota | null>;
  /** When false (passive snapshot retention), skip token log scans unless a rollover occurred. */
  estimateOnSameWindow?: boolean;
  locale?: Locale;
  nowMs?: number;
}

export type SyncCycleOutcome =
  | {
      rolledOver: true;
      reason: RolloverReason;
      archived: UsageCycleRecord;
      current: UsageCycleRecord;
      recoveredPercent: boolean;
    }
  | {
      rolledOver: false;
      changed: boolean;
      current: UsageCycleRecord;
    };

let cycleSyncTail: Promise<unknown> = Promise.resolve();

/**
 * Serializes quota-cycle mutations (manual syncs and passive snapshot persistence)
 * so concurrent triggers can never archive the same active cycle twice.
 */
export function runExclusiveCycleSync<T>(fn: () => Promise<T>): Promise<T> {
  const run = cycleSyncTail.then(fn, fn);
  cycleSyncTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Detects whether a live provider quota snapshot belongs to a NEW cycle window
 * rather than the tracked active record (natural refresh or early reset).
 */
export function detectCycleRollover(
  record: Pick<
    UsageCycleRecord,
    | "periodStartMs"
    | "periodEndMs"
    | "usedPercent"
    | "tokensTotal"
    | "cycleLabel"
  >,
  live: Pick<LiveQuotaCandidate, "percent" | "resetsAt" | "windowHours">,
  windowHours: number | null,
  nowMs = Date.now(),
): DetectedCycleRollover | null {
  const spanMs = Math.max(
    MS_PER_MINUTE,
    record.periodEndMs - record.periodStartMs,
  );
  const toleranceMs = Math.min(
    10 * MS_PER_MINUTE,
    Math.max(2 * MS_PER_MINUTE, Math.round(spanMs * 0.05)),
  );
  const nextWindow = resolveLiveCycleWindow(
    live,
    windowHours,
    record.periodStartMs,
    record.periodEndMs,
  );
  const prevPercent = record.usedPercent ?? null;

  if (
    live.resetsAt !== null &&
    Number.isFinite(live.resetsAt) &&
    live.resetsAt > 0
  ) {
    const startPastOldEnd =
      nextWindow.startMs >= record.periodEndMs - toleranceMs;
    if (startPastOldEnd) {
      return {
        reason: "naturalRefresh",
        archiveEndMs: record.periodEndMs,
        nextWindow,
      };
    }

    const endMovedForward = nextWindow.endMs > record.periodEndMs + toleranceMs;
    if (endMovedForward) {
      // Distinguish a genuine early reset from initial window alignment of a fresh draft:
      // an early reset either drops usedPercent or advances an already-tracked cycle (tokens > 0)
      // forward by a substantial interval.
      const percentDropped =
        prevPercent !== null && live.percent < prevPercent - 1;
      const trackedCycleShifted =
        record.tokensTotal > 0 &&
        nextWindow.startMs >
          record.periodStartMs + Math.max(toleranceMs, 2 * MS_PER_HOUR);
      if (percentDropped || trackedCycleShifted) {
        const archiveEndMs =
          nextWindow.startMs > record.periodStartMs
            ? Math.min(nextWindow.startMs, record.periodEndMs)
            : Math.max(
                record.periodStartMs,
                Math.min(nowMs, record.periodEndMs),
              );
        return {
          reason: "earlyReset",
          archiveEndMs,
          nextWindow,
        };
      }
    }
  }

  // Fallback when provider does not report resetsAt or resets within the same nominal window:
  // a sharp drop from >= 15% down to <= 5% mid-cycle signals an early reset.
  if (
    prevPercent !== null &&
    prevPercent >= 15 &&
    live.percent <= 5 &&
    prevPercent - live.percent >= 15 &&
    nowMs > record.periodStartMs + toleranceMs &&
    nowMs < record.periodEndMs - toleranceMs
  ) {
    const nextEnd =
      live.resetsAt !== null && live.resetsAt > nowMs
        ? live.resetsAt
        : nowMs + spanMs;
    return {
      reason: "earlyReset",
      archiveEndMs: nowMs,
      nextWindow: { startMs: nowMs, endMs: nextEnd },
    };
  }

  return null;
}

/**
 * Pure-local check (zero network/CLI calls) for whether an active cycle is expired
 * or approaching its reset time with a stale / missing usage percentage.
 */
export function isCycleNearResetAndStale(
  record: Pick<
    UsageCycleRecord,
    "status" | "periodStartMs" | "periodEndMs" | "usedPercent" | "updatedAt"
  >,
  nowMs = Date.now(),
): CycleReminderKind | null {
  if (record.status !== "active") return null;
  if (nowMs >= record.periodEndMs) return "expired";

  const spanMs = Math.max(
    MS_PER_MINUTE,
    record.periodEndMs - record.periodStartMs,
  );
  const remainingMs = record.periodEndMs - nowMs;
  const staleAgeMs = record.updatedAt > 0 ? nowMs - record.updatedAt : Infinity;

  if (spanMs <= 12 * MS_PER_HOUR) {
    const warnBeforeMs = Math.min(MS_PER_HOUR, Math.round(spanMs * 0.25));
    const staleLimitMs = MS_PER_HOUR;
    if (
      remainingMs <= warnBeforeMs &&
      (record.usedPercent == null || staleAgeMs >= staleLimitMs)
    ) {
      return "soon";
    }
    return null;
  }

  if (
    remainingMs <= 24 * MS_PER_HOUR &&
    (record.usedPercent == null || staleAgeMs >= 12 * MS_PER_HOUR)
  ) {
    return "soon";
  }
  return null;
}

function cycleGroupKey(record: UsageCycleRecord): string {
  const hours = cycleWindowHours(
    record.periodEndMs - record.periodStartMs,
    record.cycleLabel ?? "",
  );
  const bucket =
    hours !== null ? `h:${hours}` : `l:${(record.cycleLabel ?? "").trim()}`;
  return `${record.subscriptionId ?? ""}::${bucket}`;
}

/**
 * Finds unrecorded gaps between a subscription's latest archived cycle and its
 * earliest active cycle (e.g. when a cycle rolled over while the app was closed
 * or was overwritten before rollover protection existed).
 */
export function detectCycleGaps(
  subscriptions: readonly UsageSubscription[],
  cycles: readonly UsageCycleRecord[],
  locale: Locale,
): CycleGapSuggestion[] {
  const subMap = new Map(subscriptions.map((sub) => [sub.id, sub]));
  const groups = new Map<string, UsageCycleRecord[]>();
  for (const record of cycles) {
    if (!record.subscriptionId || !subMap.has(record.subscriptionId)) continue;
    const key = cycleGroupKey(record);
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }

  const suggestions: CycleGapSuggestion[] = [];
  const minGapMs = 30 * MS_PER_MINUTE;
  const maxGapMs = 90 * MS_PER_DAY;
  const overlapPadMs = 5 * MS_PER_MINUTE;

  for (const [key, list] of groups.entries()) {
    const activeList = list
      .filter((item) => item.status === "active")
      .sort((a, b) => a.periodStartMs - b.periodStartMs);
    const historyList = list
      .filter((item) => item.status !== "active")
      .sort(
        (a, b) =>
          (b.endedAtMs ?? b.periodEndMs) - (a.endedAtMs ?? a.periodEndMs),
      );
    if (activeList.length === 0 || historyList.length === 0) continue;

    const earliestActive = activeList[0];
    const latestHistory = historyList[0];
    const sub = subMap.get(earliestActive.subscriptionId ?? "");
    if (!sub?.enabled) continue;

    const gapStart = latestHistory.endedAtMs ?? latestHistory.periodEndMs;
    const activeStart = earliestActive.periodStartMs;
    const gapDuration = activeStart - gapStart;
    if (gapDuration < minGapMs || gapDuration > maxGapMs) continue;

    const covered = list.some((item) => {
      const itemStart = item.periodStartMs;
      const itemEnd = item.endedAtMs ?? item.periodEndMs;
      return (
        itemStart < activeStart - overlapPadMs &&
        itemEnd > gapStart + overlapPadMs
      );
    });
    if (covered) continue;

    const spanMs = Math.max(
      MS_PER_MINUTE,
      earliestActive.periodEndMs - earliestActive.periodStartMs,
    );
    const isNatural = gapStart + spanMs <= activeStart + 15 * MS_PER_MINUTE;
    const periodEndMs = gapStart + spanMs;
    const endedAtMs = isNatural ? periodEndMs : activeStart;
    const status = isNatural ? "naturalRefresh" : "earlyReset";

    const draft: UsageCycleRecord = {
      id: "",
      subscriptionId: sub.id,
      providerLabel:
        earliestActive.providerLabel || subscriptionProviderLabel(sub),
      accountLabel: earliestActive.accountLabel ?? sub.accountLabel ?? null,
      cycleLabel: earliestActive.cycleLabel || cycleShortLabel(sub, locale),
      periodStartMs: gapStart,
      periodEndMs,
      usedPercent: null,
      tokensTotal: 0,
      tokensEffective: null,
      tokensInput: null,
      tokensCached: null,
      tokensOutput: null,
      status,
      endedAtMs,
      note: null,
      createdAt: 0,
      updatedAt: 0,
    };

    suggestions.push({
      key: `${key}:${gapStart}:${endedAtMs}`,
      subscription: sub,
      draft,
      estimateEndMs: endedAtMs,
    });
  }

  return suggestions.sort(
    (a, b) => b.draft.periodStartMs - a.draft.periodStartMs,
  );
}

/**
 * Verifies candidate cycle gaps against purely local read-only queries.
 * Gaps with zero local tokens, zero turns, and no observed quota snapshot are
 * idle periods between on-demand cycles and are filtered out. A failed query
 * conservatively keeps only that candidate while other gaps verify normally.
 */
export async function verifyCycleGaps(
  gaps: readonly CycleGapSuggestion[],
  deps: CycleGapVerificationDeps,
): Promise<VerifiedCycleGap[]> {
  if (gaps.length === 0) return [];

  const verified = await Promise.all(
    gaps.map(async (gap): Promise<VerifiedCycleGap | null> => {
      const fromMs = gap.draft.periodStartMs;
      const toMs = gap.estimateEndMs;
      const windowHours = cycleWindowHours(
        gap.draft.periodEndMs - gap.draft.periodStartMs,
        gap.draft.cycleLabel ?? "",
      );

      const estimatePromise = deps.estimateCycleTokens({
        subscriptionId: gap.subscription.id,
        fromMs,
        toMs,
        includeExternalLogs: true,
      });
      const observedPromise = deps.observedCycleQuota
        ? deps.observedCycleQuota({
            subscriptionId: gap.subscription.id,
            fromMs,
            toMs,
            includeExternalLogs: true,
            windowHours,
          })
        : Promise.resolve(null);

      const [estimateResult, observedResult] = await Promise.allSettled([
        estimatePromise,
        observedPromise,
      ]);
      const verificationFailed =
        estimateResult.status === "rejected" ||
        observedResult.status === "rejected";
      const totals =
        estimateResult.status === "fulfilled" ? estimateResult.value : null;
      const observed =
        observedResult.status === "fulfilled"
          ? (observedResult.value ?? null)
          : null;
      const totalTokens = totals?.totalTokens ?? 0;
      const turnCount = totals?.turnCount ?? 0;
      const observedUsedPercent = observed?.usedPercent ?? null;
      const hasEvidence = totalTokens > 0 || turnCount > 0 || observed !== null;

      if (!hasEvidence && !verificationFailed) return null;

      return {
        ...gap,
        evidence: { totalTokens, turnCount, observedUsedPercent },
        ...(verificationFailed ? { verificationFailed: true } : {}),
      };
    }),
  );

  return verified.filter((gap): gap is VerifiedCycleGap => gap !== null);
}

export const DISMISSED_CYCLE_GAP_STORAGE_KEY = "braid-dismissed-cycle-gaps-v1";

export const MAX_DISMISSED_CYCLE_GAPS = 100;

function cycleGapStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function normalizeDismissedGapKeys(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const key of keys) {
    if (typeof key !== "string") continue;
    const clean = key.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized.slice(-MAX_DISMISSED_CYCLE_GAPS);
}

/** Loads persisted dismissed gap keys with corrupt-JSON and storage-error fallbacks. */
export function loadDismissedCycleGapKeys(): string[] {
  const storage = cycleGapStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(DISMISSED_CYCLE_GAP_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeDismissedGapKeys(
      parsed.filter((item): item is string => typeof item === "string"),
    );
  } catch {
    return [];
  }
}

/** Persists the given dismissed gap keys (deduplicated and capped) and returns the stored list. */
export function saveDismissedCycleGapKeys(keys: readonly string[]): string[] {
  const normalized = normalizeDismissedGapKeys(keys);
  const storage = cycleGapStorage();
  if (storage) {
    try {
      if (normalized.length === 0) {
        storage.removeItem(DISMISSED_CYCLE_GAP_STORAGE_KEY);
      } else {
        storage.setItem(
          DISMISSED_CYCLE_GAP_STORAGE_KEY,
          JSON.stringify(normalized),
        );
      }
    } catch {
      // Ignore private-mode or quota storage failures.
    }
  }
  return normalized;
}

/** Marks one cycle gap as dismissed and returns the updated persisted key list. */
export function dismissCycleGap(key: string): string[] {
  const clean = key.trim();
  const existing = loadDismissedCycleGapKeys();
  if (!clean) return existing;
  return saveDismissedCycleGapKeys([...existing, clean]);
}

/** Restores one previously dismissed cycle gap key. */
export function restoreDismissedCycleGap(key: string): string[] {
  const clean = key.trim();
  return saveDismissedCycleGapKeys(
    loadDismissedCycleGapKeys().filter((item) => item !== clean),
  );
}

/** Restores all dismissed cycle gaps and clears their persisted storage entry. */
export function clearDismissedCycleGapKeys(): string[] {
  return saveDismissedCycleGapKeys([]);
}

function appendRolloverNote(
  existingNote: string | null | undefined,
  addition: string,
): string {
  const base = existingNote?.trim() ?? "";
  if (!base) return addition;
  if (base.includes(addition)) return base;
  return `${base}\n${addition}`;
}

function roundTenth(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

/**
 * Syncs one active cycle against a live provider snapshot while NEVER overwriting
 * a rolled-over cycle in place. On rollover, archives the previous cycle with
 * exact local-log tokens and the best available pre-reset percentage, then opens
 * a fresh active cycle for the new window.
 */
export async function syncCycleWithRollover(
  record: UsageCycleRecord,
  sub: UsageSubscription,
  usageSnapshot: Record<string, ProviderUsage | null>,
  deps: SyncCycleDeps,
): Promise<SyncCycleOutcome> {
  const nowMs = deps.nowMs ?? Date.now();
  const locale = deps.locale ?? "zh-CN";
  const windowHours = cycleWindowHours(
    record.periodEndMs - record.periodStartMs,
    record.cycleLabel ?? "",
  );
  const live = pickLiveQuotaItem(sub, usageSnapshot, windowHours, {
    hintText: cycleMatchHintText(record),
    preferredResetsAt: record.periodEndMs,
  });

  if (live) {
    const rollover = detectCycleRollover(record, live, windowHours, nowMs);
    if (rollover) {
      const [oldTotals, observed] = await Promise.all([
        deps.estimateCycleTokens({
          subscriptionId: sub.id,
          fromMs: record.periodStartMs,
          toMs: rollover.archiveEndMs,
          includeExternalLogs: true,
        }),
        deps.observedCycleQuota
          ? deps
              .observedCycleQuota({
                subscriptionId: sub.id,
                fromMs: record.periodStartMs,
                toMs: rollover.archiveEndMs,
                includeExternalLogs: true,
                windowHours,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      const useObserved =
        observed !== null &&
        (record.usedPercent == null ||
          observed.observedAtMs >= record.updatedAt ||
          observed.usedPercent > record.usedPercent);

      let archivedPercent: number | null;
      let autoNote: string;
      if (useObserved && observed) {
        archivedPercent = roundTenth(observed.usedPercent);
        autoNote = translate(
          "usage.cycle.rollover.noteRecovered",
          { time: formatCycleDateTime(observed.observedAtMs) },
          locale,
        );
      } else if (record.usedPercent != null) {
        archivedPercent = record.usedPercent;
        autoNote =
          record.updatedAt > 0
            ? translate(
                "usage.cycle.rollover.noteLastKnown",
                { time: formatCycleDateTime(record.updatedAt) },
                locale,
              )
            : translate(
                "usage.cycle.rollover.noteAutoArchived",
                undefined,
                locale,
              );
      } else {
        archivedPercent = null;
        autoNote = translate(
          "usage.cycle.rollover.noteUnrecorded",
          undefined,
          locale,
        );
      }

      const oldTokens = applyCycleTokenEstimate(
        record,
        { startMs: record.periodStartMs, endMs: rollover.archiveEndMs },
        oldTotals,
      );
      const archived = await deps.saveCycle({
        ...record,
        usedPercent: archivedPercent,
        tokensTotal: oldTokens.tokensTotal,
        tokensEffective: oldTokens.tokensEffective,
        tokensInput: oldTokens.tokensInput,
        tokensCached: oldTokens.tokensCached,
        tokensOutput: oldTokens.tokensOutput,
        status: rollover.reason,
        endedAtMs: rollover.archiveEndMs,
        note: appendRolloverNote(record.note, autoNote),
      });

      const nextTotals = await deps.estimateCycleTokens({
        subscriptionId: sub.id,
        fromMs: rollover.nextWindow.startMs,
        toMs: rollover.nextWindow.endMs,
        includeExternalLogs: true,
      });
      const nextTokens = applyCycleTokenEstimate(
        {
          periodStartMs: rollover.nextWindow.startMs,
          periodEndMs: rollover.nextWindow.endMs,
          tokensTotal: 0,
        },
        rollover.nextWindow,
        nextTotals,
      );
      const current = await deps.saveCycle({
        id: "",
        subscriptionId: record.subscriptionId ?? sub.id,
        providerLabel: record.providerLabel,
        accountLabel: record.accountLabel ?? null,
        cycleLabel: record.cycleLabel,
        periodStartMs: rollover.nextWindow.startMs,
        periodEndMs: rollover.nextWindow.endMs,
        usedPercent: roundTenth(live.percent),
        tokensTotal: nextTokens.tokensTotal,
        tokensEffective: nextTokens.tokensEffective,
        tokensInput: nextTokens.tokensInput,
        tokensCached: nextTokens.tokensCached,
        tokensOutput: nextTokens.tokensOutput,
        status: "active",
        endedAtMs: null,
        note: null,
        createdAt: 0,
        updatedAt: 0,
      });

      return {
        rolledOver: true,
        reason: rollover.reason,
        archived,
        current,
        recoveredPercent: Boolean(useObserved && observed),
      };
    }
  }

  const nextWindow = live
    ? resolveLiveCycleWindow(
        live,
        windowHours,
        record.periodStartMs,
        record.periodEndMs,
      )
    : { startMs: record.periodStartMs, endMs: record.periodEndMs };
  const nextUsedPercent = live
    ? roundTenth(live.percent)
    : (record.usedPercent ?? null);

  if (deps.estimateOnSameWindow === false) {
    const percentChanged = nextUsedPercent !== (record.usedPercent ?? null);
    const windowChanged =
      Math.abs(nextWindow.startMs - record.periodStartMs) >= MS_PER_MINUTE ||
      Math.abs(nextWindow.endMs - record.periodEndMs) >= MS_PER_MINUTE;
    if (!percentChanged && !windowChanged) {
      return { rolledOver: false, changed: false, current: record };
    }
    const saved = await deps.saveCycle({
      ...record,
      periodStartMs: nextWindow.startMs,
      periodEndMs: nextWindow.endMs,
      usedPercent: nextUsedPercent,
    });
    return { rolledOver: false, changed: true, current: saved };
  }

  const totals = await deps.estimateCycleTokens({
    subscriptionId: sub.id,
    fromMs: nextWindow.startMs,
    toMs: nextWindow.endMs,
    includeExternalLogs: true,
  });
  const tokenFields = applyCycleTokenEstimate(record, nextWindow, totals);

  const saved = await deps.saveCycle({
    ...record,
    periodStartMs: nextWindow.startMs,
    periodEndMs: nextWindow.endMs,
    usedPercent: nextUsedPercent,
    tokensTotal: tokenFields.tokensTotal,
    tokensEffective: tokenFields.tokensEffective,
    tokensInput: tokenFields.tokensInput,
    tokensCached: tokenFields.tokensCached,
    tokensOutput: tokenFields.tokensOutput,
  });
  return { rolledOver: false, changed: true, current: saved };
}
