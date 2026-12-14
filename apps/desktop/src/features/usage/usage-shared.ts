import type { ProviderUsage, UsageSubscription } from "@braid/protocol-ts";
import { type Locale, t as translate } from "../../i18n";
import { quotaWindowHours } from "./quota-cycle-utils";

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

/** Highest usage among matching windows. Never substitute another known period. */
export function pickLiveQuotaItem(
  sub: UsageSubscription,
  usageByProvider: Record<string, ProviderUsage | null>,
  hours: number | null,
): { percent: number; resetsAt: number | null } | null {
  let best: { percent: number; resetsAt: number | null } | null = null;
  const items = findMatchingLiveQuotas(sub, usageByProvider)
    .flatMap(({ usage }) => usage.items)
    .filter((item) => item.usedPercent !== null);
  for (const item of items) {
    const window = quotaWindowHours(item.label);
    if (window === null ? items.length !== 1 : window !== hours) continue;
    if (item.usedPercent === null || item.usedPercent === undefined) continue;
    if (!best || item.usedPercent > best.percent) {
      best = { percent: item.usedPercent, resetsAt: item.resetsAt ?? null };
    }
  }
  return best;
}
