import type {
  UsageCycleRecord,
  UsageCycleStatus,
  UsageSubscription,
} from "@braid/protocol-ts";
import { type Locale, t as translate } from "../../i18n";
import { usageWindowPatterns } from "../../i18n/search-keywords";

export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;

/** Closed (non-active) cycle reasons in display order. */
export const ARCHIVE_REASONS = [
  "naturalRefresh",
  "earlyReset",
  "subscriptionEnded",
  "manual",
] as const satisfies readonly UsageCycleStatus[];

export type ArchiveReason = (typeof ARCHIVE_REASONS)[number];

export const PAGE_SIZE_OPTIONS = [10, 20, 50] as const;

/**
 * Parses a token amount typed as plain digits (`27879525`), with separators
 * (`27,879,525`) or with a unit suffix (`27.88M`, `533K`, `1.2B`).
 * Returns `null` for blank or unrecognised input.
 */
export function parseTokenInput(raw: string): number | null {
  const text = raw.trim().replace(/[,\s_]/g, "");
  if (!text) return null;
  const match = /^(\d+(?:\.\d+)?|\.\d+)([kKmMbBgG]?)$/.exec(text);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  const unit = match[2].toLowerCase();
  const factor =
    unit === "k"
      ? 1_000
      : unit === "m"
        ? 1_000_000
        : unit === "b" || unit === "g"
          ? 1_000_000_000
          : 1;
  const value = Math.round(base * factor);
  return Number.isSafeInteger(value) ? value : null;
}

/** Formats a whole token count with thousands separators (`27,879,525`). */
export function formatTokensFull(value: number, locale: Locale): string {
  return new Intl.NumberFormat(locale === "en" ? "en-US" : "zh-CN", {
    maximumFractionDigits: 0,
  }).format(value);
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Formats epoch ms as `YYYY/M/D HH:mm` in local time. */
export function formatCycleDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Epoch ms to the `YYYY-MM-DDTHH:mm` value used by `datetime-local` inputs. */
export function toDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Parses a `datetime-local` value back to epoch ms; `null` when invalid. */
export function fromDatetimeLocalValue(value: string): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Compact countdown parts such as `3d 3h`, `5h 12m`, or `8m`. */
export function formatCountdownParts(remainingMs: number): string {
  const totalMinutes = Math.max(0, Math.ceil(remainingMs / MS_PER_MINUTE));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** Localised reset countdown (`3d 3h 后重置`) or an expired marker. */
export function formatResetCountdown(
  resetMs: number,
  nowMs: number,
  locale: Locale,
): { text: string; expired: boolean } {
  if (resetMs - nowMs <= 0) {
    return {
      text: translate("usage.cycle.reset.expired", undefined, locale),
      expired: true,
    };
  }
  return {
    text: translate(
      "usage.cycle.reset.in",
      { parts: formatCountdownParts(resetMs - nowMs) },
      locale,
    ),
    expired: false,
  };
}

/** Severity band for the usage donut: below 60, 60–84, and 85+ percent. */
export function usageLevel(percent: number): "ok" | "warn" | "danger" {
  if (percent >= 85) return "danger";
  if (percent >= 60) return "warn";
  return "ok";
}

/** Clamps a percent into 0–100 and rounds it for display. */
export function roundPercent(percent: number): number {
  return Math.round(Math.min(100, Math.max(0, percent)));
}

/** Effective (non-cached) tokens from a local-log estimate: `(input - cached) + output`. */
export function effectiveTokensFromTotals(totals: {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}): number {
  return (
    Math.max(0, totals.inputTokens - totals.cachedTokens) + totals.outputTokens
  );
}

/** Builds the next record that starts right after an archived cycle. */
export function buildNextCycle(
  archived: UsageCycleRecord,
  startMs: number,
): UsageCycleRecord {
  const span = Math.max(
    MS_PER_MINUTE,
    archived.periodEndMs - archived.periodStartMs,
  );
  return {
    id: "",
    subscriptionId: archived.subscriptionId ?? null,
    providerLabel: archived.providerLabel,
    accountLabel: archived.accountLabel ?? null,
    cycleLabel: archived.cycleLabel,
    periodStartMs: startMs,
    periodEndMs: startMs + span,
    usedPercent: null,
    tokensTotal: 0,
    tokensEffective: null,
    status: "active",
    endedAtMs: null,
    note: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** Draft values for a new record linked to a subscription at `nowMs`. */
export function draftFromSubscription(
  sub: UsageSubscription,
  label: string,
  providerLabel: string,
  nowMs: number,
  window?: { startMs: number; endMs: number },
): UsageCycleRecord {
  const hours =
    sub.billingCycle === "customHours" ? (sub.customCycleHours ?? 5) : null;
  const span =
    hours !== null
      ? hours * MS_PER_HOUR
      : sub.billingCycle === "weekly"
        ? 7 * MS_PER_DAY
        : sub.billingCycle === "customDays"
          ? (sub.customCycleDays ?? 30) * MS_PER_DAY
          : 30 * MS_PER_DAY;
  const startMs = window?.startMs ?? nowMs;
  return {
    id: "",
    subscriptionId: sub.id,
    providerLabel,
    accountLabel: sub.accountLabel ?? null,
    cycleLabel: label,
    periodStartMs: startMs,
    periodEndMs: window?.endMs ?? startMs + span,
    usedPercent: null,
    tokensTotal: 0,
    tokensEffective: null,
    status: "active",
    endedAtMs: null,
    note: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** Returns one page of `items` (1-based `page`) plus pagination metadata. */
export function paginate<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
): { rows: T[]; page: number; pages: number; from: number; to: number } {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.min(Math.max(1, page), pages);
  const start = (safePage - 1) * pageSize;
  const rows = items.slice(start, start + pageSize);
  return {
    rows,
    page: safePage,
    pages,
    from: items.length === 0 ? 0 : start + 1,
    to: start + rows.length,
  };
}

/** Identify the duration advertised by an official quota window. */
export function quotaWindowHours(label: string): number | null {
  const { hours, days, minutes, weekly, short } = usageWindowPatterns;
  const hoursMatch = label.match(hours);
  if (hoursMatch) return Number(hoursMatch[1]);
  const daysMatch = label.match(days);
  if (daysMatch) return Number(daysMatch[1]) * 24;
  const minutesMatch = label.match(minutes);
  if (minutesMatch) return Number(minutesMatch[1]) / 60;
  if (weekly.test(label)) return 168;
  if (short.test(label)) return 5;
  return null;
}

/** Prefer actual cycle length, tolerating daylight-saving changes for weekly records. */
export function cycleWindowHours(spanMs: number, label: string): number | null {
  const hours = spanMs / MS_PER_HOUR;
  if (Math.abs(hours - 168) <= 1) return 168;
  if (Math.abs(hours - 5) < 0.02) return 5;
  return quotaWindowHours(label) ?? (hours > 0 ? Math.round(hours) : null);
}
