import type {
  ProviderInfo,
  ProviderUsage,
  UsageSubscription,
  UsageTotals,
} from "@braid/protocol-ts";
import { type Locale, t as translate } from "../../i18n";
import {
  effectiveTokensFromTotals,
  MS_PER_HOUR,
  MS_PER_MINUTE,
  quotaWindowHours,
} from "./quota-cycle-utils";

/** Strips an `ssh:<host>:` prefix so remote agents group with their local counterpart. */
export function canonicalProviderId(provider: string): string {
  const trimmed = provider.trim();
  if (trimmed.startsWith("ssh:")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf(":");
    if (sep > 0 && sep + 1 < rest.length) {
      return rest.slice(sep + 1);
    }
  }
  return trimmed;
}

export function providerColorVar(provider: string): string {
  const canon = canonicalProviderId(provider);
  if (canon === "agy") return "var(--p-agy)";
  if (canon === "codex") return "var(--p-codex)";
  if (canon === "claude") return "var(--p-claude)";
  if (canon === "opencode") return "var(--p-opencode)";
  if (canon === "pi") return "var(--p-pi)";
  return "var(--p-acp)";
}

export function formatProviderName(provider: string): string {
  const canon = canonicalProviderId(provider);
  const baseLabel =
    canon === "agy"
      ? "Antigravity"
      : canon === "codex"
        ? "Codex"
        : canon === "claude"
          ? "Claude Code"
          : canon === "opencode"
            ? "OpenCode"
            : canon === "pi"
              ? "Pi Agent"
              : canon;
  if (provider.startsWith("ssh:")) {
    const rest = provider.slice(4);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const host = rest.slice(0, sep);
      return `${baseLabel} · ${host}`;
    }
  }
  return baseLabel;
}

/** Human readable cycle length for a subscription (monthly / every 5 hours / ...). */
export function formatCycleLabel(
  sub: UsageSubscription,
  locale: Locale,
): string {
  switch (sub.billingCycle) {
    case "monthly":
      return translate("usage.dashboard.sub.cycle.monthly", undefined, locale);
    case "quarterly":
      return translate(
        "usage.dashboard.sub.cycle.quarterly",
        undefined,
        locale,
      );
    case "yearly":
      return translate("usage.dashboard.sub.cycle.yearly", undefined, locale);
    case "weekly":
      return translate("usage.dashboard.sub.cycle.weekly", undefined, locale);
    case "customDays":
      return translate(
        "usage.dashboard.sub.cycle.customDays",
        { days: sub.customCycleDays ?? 30 },
        locale,
      );
    case "customHours":
      return translate(
        "usage.dashboard.sub.cycle.customHours",
        { hours: sub.customCycleHours ?? 5 },
        locale,
      );
  }
}

/** Short cycle badge (`5h`, week, month ...) preferring the user-defined label. */
export function cycleShortLabel(
  sub: UsageSubscription,
  locale: Locale,
): string {
  const custom = sub.cycleShortLabel?.trim();
  if (custom) return custom;
  switch (sub.billingCycle) {
    case "customHours":
      return `${sub.customCycleHours ?? 5}h`;
    case "customDays":
      return `${sub.customCycleDays ?? 30}d`;
    case "weekly":
      return translate("usage.cycle.short.week", undefined, locale);
    case "quarterly":
      return translate("usage.cycle.short.quarter", undefined, locale);
    case "yearly":
      return translate("usage.cycle.short.year", undefined, locale);
    case "monthly":
      return translate("usage.cycle.short.month", undefined, locale);
  }
}

/** Provider display name for a subscription: its first matched agent or the plan name. */
export function subscriptionProviderLabel(sub: UsageSubscription): string {
  const first = sub.providers[0];
  return first ? formatProviderName(first) : sub.name;
}

/** Live official quota snapshots whose provider matches the subscription. */
export function findMatchingLiveQuotas(
  sub: UsageSubscription,
  usageByProvider: Record<string, ProviderUsage | null>,
): Array<{ providerId: string; usage: ProviderUsage }> {
  const matched: Array<{ providerId: string; usage: ProviderUsage }> = [];
  for (const [providerId, snapshot] of Object.entries(usageByProvider)) {
    if (!snapshot || snapshot.items.length === 0) continue;
    if (sub.providers.length === 0) {
      matched.push({ providerId, usage: snapshot });
      continue;
    }
    const canon = canonicalProviderId(providerId);
    const hits = sub.providers.some(
      (p) =>
        p === providerId ||
        (sub.includeRemote && canon === canonicalProviderId(p)),
    );
    if (hits) {
      matched.push({ providerId, usage: snapshot });
    }
  }
  return matched;
}

const AGY_NATIVE_RE = /\bgemini\b/i;
const AGY_THIRD_PARTY_RE =
  /\b(claude|gpt|openai|anthropic|third[- ]?party|o1|o3|o4|sonnet|opus|haiku)\b/i;
const CODEX_SECONDARY_RE = /\bspark\b/i;

export interface LiveQuotaCandidate {
  providerId: string;
  label: string;
  /** Group/bucket display label with trailing window suffix stripped when possible. */
  bucketLabel: string;
  percent: number;
  resetsAt: number | null;
  windowHours: number | null;
}

export interface PickLiveQuotaOptions {
  /** Extra record text (providerLabel / cycleLabel / note) for bucket disambiguation. */
  hintText?: string;
  /** Existing cycle end time used only as a tie-breaker within the same bucket tier. */
  preferredResetsAt?: number | null;
}

/** Strips a trailing window segment (e.g. `Gemini Models · Weekly` -> `Gemini Models`). */
export function extractQuotaBucketLabel(label: string): string {
  const parts = label
    .split("·")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 1 && quotaWindowHours(parts[parts.length - 1]) !== null) {
    return parts.slice(0, -1).join(" · ");
  }
  return label.trim();
}

/** Provider ids matching a subscription (optionally including SSH remote counterparts). */
export function providerIdsForSubscription(
  sub: UsageSubscription,
  providers: readonly Pick<ProviderInfo, "id">[],
): string[] {
  if (sub.providers.length === 0) {
    return providers.map((provider) => provider.id);
  }
  return providers
    .filter((provider) => {
      const canon = canonicalProviderId(provider.id);
      return sub.providers.some(
        (target) =>
          target === provider.id ||
          (sub.includeRemote && canon === canonicalProviderId(target)),
      );
    })
    .map((provider) => provider.id);
}

/** Builds disambiguation hint text from a quota cycle record's descriptive fields. */
export function cycleMatchHintText(record: {
  providerLabel?: string | null;
  cycleLabel?: string | null;
  note?: string | null;
}): string {
  return [record.providerLabel, record.cycleLabel, record.note]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(" ");
}

function candidatePriorityTier(
  providerId: string,
  itemLabel: string,
  contextText: string,
): number {
  const canon = canonicalProviderId(providerId);
  if (canon === "agy") {
    const wantsThirdParty =
      AGY_THIRD_PARTY_RE.test(contextText) && !AGY_NATIVE_RE.test(contextText);
    if (wantsThirdParty) {
      return AGY_THIRD_PARTY_RE.test(itemLabel) ? 0 : 1;
    }
    if (AGY_NATIVE_RE.test(itemLabel)) return 0;
    if (!AGY_THIRD_PARTY_RE.test(itemLabel)) return 1;
    return 2;
  }
  if (canon === "codex") {
    const wantsSecondary = CODEX_SECONDARY_RE.test(contextText);
    const isSecondary = CODEX_SECONDARY_RE.test(itemLabel);
    return wantsSecondary ? (isSecondary ? 0 : 1) : isSecondary ? 1 : 0;
  }
  return 0;
}

/**
 * All matching-window live quota candidates ranked by bucket relevance.
 * For Antigravity (`agy`), native Gemini buckets rank ahead of third-party Claude/GPT
 * buckets unless the subscription or cycle explicitly targets Claude/GPT.
 */
export function findLiveQuotaCandidates(
  sub: UsageSubscription,
  usageByProvider: Record<string, ProviderUsage | null>,
  hours: number | null,
  options?: PickLiveQuotaOptions,
): LiveQuotaCandidate[] {
  const matchedEntries = findMatchingLiveQuotas(sub, usageByProvider).flatMap(
    ({ providerId, usage }) =>
      usage.items
        .filter(
          (item) => item.usedPercent !== null && item.usedPercent !== undefined,
        )
        .map((item) => ({ providerId, item })),
  );

  const contextText = [
    sub.name ?? "",
    sub.cycleShortLabel ?? "",
    ...(sub.modelPatterns ?? []),
    options?.hintText ?? "",
  ].join(" ");
  const normalizedPatterns = (sub.modelPatterns ?? [])
    .map((pattern) => pattern.trim().toLowerCase())
    .filter(Boolean);
  const preferredResetsAt =
    options?.preferredResetsAt !== undefined &&
    options.preferredResetsAt !== null &&
    Number.isFinite(options.preferredResetsAt) &&
    options.preferredResetsAt > 0
      ? options.preferredResetsAt
      : null;

  const ranked: Array<{
    candidate: LiveQuotaCandidate;
    tier: number;
    patternBonus: number;
    index: number;
  }> = [];

  for (let i = 0; i < matchedEntries.length; i++) {
    const { providerId, item } = matchedEntries[i];
    const windowHours = quotaWindowHours(item.label);
    if (
      windowHours === null ? matchedEntries.length !== 1 : windowHours !== hours
    ) {
      continue;
    }
    if (item.usedPercent === null || item.usedPercent === undefined) continue;
    const lowerLabel = item.label.toLowerCase();
    const patternBonus =
      normalizedPatterns.length > 0 &&
      normalizedPatterns.some((pattern) => lowerLabel.includes(pattern))
        ? 0
        : 1;
    ranked.push({
      candidate: {
        providerId,
        label: item.label,
        bucketLabel: extractQuotaBucketLabel(item.label),
        percent: item.usedPercent,
        resetsAt: item.resetsAt ?? null,
        windowHours,
      },
      tier: candidatePriorityTier(providerId, item.label, contextText),
      patternBonus,
      index: i,
    });
  }

  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.patternBonus !== b.patternBonus)
      return a.patternBonus - b.patternBonus;
    if (
      preferredResetsAt !== null &&
      a.candidate.resetsAt !== null &&
      b.candidate.resetsAt !== null
    ) {
      const distA = Math.abs(a.candidate.resetsAt - preferredResetsAt);
      const distB = Math.abs(b.candidate.resetsAt - preferredResetsAt);
      if (Math.abs(distA - distB) > MS_PER_MINUTE) {
        return distA - distB;
      }
    }
    if (a.candidate.percent !== b.candidate.percent) {
      return b.candidate.percent - a.candidate.percent;
    }
    return a.index - b.index;
  });

  return ranked.map((entry) => entry.candidate);
}

/** Best matching live quota item for the requested cycle window. Never substitute another period. */
export function pickLiveQuotaItem(
  sub: UsageSubscription,
  usageByProvider: Record<string, ProviderUsage | null>,
  hours: number | null,
  options?: PickLiveQuotaOptions,
): LiveQuotaCandidate | null {
  return (
    findLiveQuotaCandidates(sub, usageByProvider, hours, options)[0] ?? null
  );
}

/** Aligns cycle start and end times to an official live quota reset timestamp. */
export function resolveLiveCycleWindow(
  live: Pick<LiveQuotaCandidate, "resetsAt" | "windowHours">,
  fallbackWindowHours: number | null,
  currentStartMs: number,
  currentEndMs: number,
): { startMs: number; endMs: number } {
  if (
    live.resetsAt === null ||
    !Number.isFinite(live.resetsAt) ||
    live.resetsAt <= 0
  ) {
    return { startMs: currentStartMs, endMs: currentEndMs };
  }
  const hours = live.windowHours ?? fallbackWindowHours;
  const spanMs =
    hours !== null && hours > 0
      ? Math.round(hours * MS_PER_HOUR)
      : Math.max(MS_PER_MINUTE, currentEndMs - currentStartMs);
  return {
    startMs: Math.max(0, live.resetsAt - spanMs),
    endMs: live.resetsAt,
  };
}

/**
 * Merges a local-log token estimate into an existing cycle record without wiping
 * manually entered tokens when the period did not shift and local logs have zero data.
 */
export function applyCycleTokenEstimate(
  current: {
    periodStartMs: number;
    periodEndMs: number;
    tokensTotal: number;
    tokensEffective?: number | null;
    tokensInput?: number | null;
    tokensCached?: number | null;
    tokensOutput?: number | null;
  },
  nextWindow: { startMs: number; endMs: number },
  totals: UsageTotals,
): {
  tokensTotal: number;
  tokensEffective: number | null;
  tokensInput: number | null;
  tokensCached: number | null;
  tokensOutput: number | null;
} {
  const periodChanged =
    Math.abs(nextWindow.startMs - current.periodStartMs) >= MS_PER_MINUTE ||
    Math.abs(nextWindow.endMs - current.periodEndMs) >= MS_PER_MINUTE;
  const hasLocalData = totals.totalTokens > 0 || totals.turnCount > 0;
  if (!hasLocalData && !periodChanged && current.tokensTotal > 0) {
    return {
      tokensTotal: current.tokensTotal,
      tokensEffective: current.tokensEffective ?? null,
      tokensInput: current.tokensInput ?? null,
      tokensCached: current.tokensCached ?? null,
      tokensOutput: current.tokensOutput ?? null,
    };
  }
  return {
    tokensTotal: totals.totalTokens,
    tokensEffective: effectiveTokensFromTotals(totals),
    tokensInput: totals.inputTokens,
    tokensCached: totals.cachedTokens,
    tokensOutput: totals.outputTokens,
  };
}
