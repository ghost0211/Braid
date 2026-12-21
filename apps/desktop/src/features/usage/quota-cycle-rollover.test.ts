import type {
  ProviderUsage,
  UsageCycleObservedQuota,
  UsageCycleRecord,
  UsageSubscription,
  UsageTotals,
} from "@braid/protocol-ts";
import { describe, expect, test, vi } from "vitest";
import {
  detectCycleGaps,
  detectCycleRollover,
  isCycleNearResetAndStale,
  syncCycleWithRollover,
} from "./quota-cycle-rollover";
import { MS_PER_DAY, MS_PER_HOUR, MS_PER_MINUTE } from "./quota-cycle-utils";

function makeSub(
  id: string,
  provider: string,
  name: string,
  accountLabel: string | null = null,
): UsageSubscription {
  return {
    id,
    name,
    billingCycle: "weekly",
    customCycleDays: null,
    customCycleHours: null,
    cycleAnchorDay: 1,
    feeAmount: 0,
    currency: "USD",
    providers: [provider],
    modelPatterns: [],
    includeRemote: true,
    enabled: true,
    accountLabel,
    cycleShortLabel: "周",
  };
}

function makeCycle(
  overrides: Partial<UsageCycleRecord> &
    Pick<
      UsageCycleRecord,
      "id" | "subscriptionId" | "periodStartMs" | "periodEndMs"
    >,
): UsageCycleRecord {
  return {
    providerLabel: "Codex",
    accountLabel: "chatgpt1",
    cycleLabel: "周",
    usedPercent: 50,
    tokensTotal: 10_000_000,
    tokensEffective: 1_000_000,
    tokensInput: 9_500_000,
    tokensCached: 9_000_000,
    tokensOutput: 500_000,
    status: "active",
    endedAtMs: null,
    note: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const ZERO_TOTALS: UsageTotals = {
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  turnCount: 0,
  taskCount: 0,
  activeDays: 0,
  totalDurationMs: 0,
};

describe("quota-cycle-rollover", () => {
  test("detects natural refresh when the new window starts at or after the old window end", () => {
    const oldStart = Date.UTC(2026, 11, 13, 6, 1, 0);
    const oldEnd = oldStart + 7 * MS_PER_DAY;
    const nextStart = Date.UTC(2026, 11, 20, 23, 40, 0);
    const nextEnd = nextStart + 7 * MS_PER_DAY;

    const result = detectCycleRollover(
      makeCycle({
        id: "agy-1",
        subscriptionId: "sub-agy",
        providerLabel: "Antigravity",
        periodStartMs: oldStart,
        periodEndMs: oldEnd,
        usedPercent: 40,
      }),
      { percent: 0, resetsAt: nextEnd, windowHours: 168 },
      168,
      nextStart + MS_PER_HOUR,
    );

    expect(result).not.toBeNull();
    expect(result?.reason).toBe("naturalRefresh");
    expect(result?.archiveEndMs).toBe(oldEnd);
    expect(result?.nextWindow).toEqual({ startMs: nextStart, endMs: nextEnd });
  });

  test("detects early reset when Codex resets mid-week to a new 7d window", () => {
    const oldStart = Date.UTC(2026, 11, 15, 18, 44, 0);
    const oldEnd = oldStart + 7 * MS_PER_DAY;
    const resetAt = Date.UTC(2026, 11, 19, 22, 11, 0);
    const nextEnd = resetAt + 7 * MS_PER_DAY;

    const result = detectCycleRollover(
      makeCycle({
        id: "codex-1",
        subscriptionId: "sub-codex",
        periodStartMs: oldStart,
        periodEndMs: oldEnd,
        usedPercent: 62,
      }),
      { percent: 1, resetsAt: nextEnd, windowHours: 168 },
      168,
      resetAt + 12 * MS_PER_HOUR,
    );

    expect(result).not.toBeNull();
    expect(result?.reason).toBe("earlyReset");
    expect(result?.archiveEndMs).toBe(resetAt);
    expect(result?.nextWindow).toEqual({ startMs: resetAt, endMs: nextEnd });
  });

  test("treats small clock jitter and initial alignment of an empty draft as the same cycle", () => {
    const start = Date.UTC(2026, 11, 14, 0, 0, 0);
    const end = start + 7 * MS_PER_DAY;

    // 4 minutes jitter on a 7-day cycle is NOT a rollover
    expect(
      detectCycleRollover(
        makeCycle({
          id: "c-jitter",
          subscriptionId: "sub-codex",
          periodStartMs: start,
          periodEndMs: end,
          usedPercent: 55,
        }),
        { percent: 58, resetsAt: end + 4 * MS_PER_MINUTE, windowHours: 168 },
        168,
        start + 3 * MS_PER_DAY,
      ),
    ).toBeNull();

    // Fresh draft (tokensTotal = 0) whose percent goes UP (12 -> 40) while aligning end time
    expect(
      detectCycleRollover(
        makeCycle({
          id: "c-draft",
          subscriptionId: "sub-agy",
          periodStartMs: start,
          periodEndMs: end,
          usedPercent: 12,
          tokensTotal: 0,
        }),
        { percent: 40, resetsAt: end + 45 * MS_PER_HOUR, windowHours: 168 },
        168,
        start + 6 * MS_PER_DAY,
      ),
    ).toBeNull();
  });

  test("detects early reset on sharp usage drop within the same nominal window", () => {
    const start = Date.UTC(2026, 11, 14, 0, 0, 0);
    const end = start + 7 * MS_PER_DAY;
    const now = start + 3 * MS_PER_DAY;

    const result = detectCycleRollover(
      makeCycle({
        id: "c-drop",
        subscriptionId: "sub-codex",
        periodStartMs: start,
        periodEndMs: end,
        usedPercent: 82,
      }),
      { percent: 1, resetsAt: null, windowHours: 168 },
      168,
      now,
    );

    expect(result).not.toBeNull();
    expect(result?.reason).toBe("earlyReset");
    expect(result?.archiveEndMs).toBe(now);
  });

  test("syncCycleWithRollover archives old cycle with recovered Codex quota & tokens and opens a new active cycle", async () => {
    const sub = makeSub("sub-codex", "codex", "ChatGPT / Codex", "chatgpt1");
    const oldStart = Date.UTC(2026, 11, 15, 18, 44, 0);
    const oldEnd = oldStart + 7 * MS_PER_DAY;
    const resetAt = Date.UTC(2026, 11, 19, 22, 11, 0);
    const nextEnd = resetAt + 7 * MS_PER_DAY;
    const observedAt = resetAt - 2 * MS_PER_HOUR;

    const record = makeCycle({
      id: "cyc-old",
      subscriptionId: sub.id,
      periodStartMs: oldStart,
      periodEndMs: oldEnd,
      usedPercent: 45,
      updatedAt: oldStart + 2 * MS_PER_DAY,
    });

    const savedRecords: UsageCycleRecord[] = [];
    const saveCycle = vi.fn(async (rec: UsageCycleRecord) => {
      const stored = { ...rec, id: rec.id || "cyc-new" };
      savedRecords.push(stored);
      return stored;
    });
    const estimateCycleTokens = vi.fn(async (query) =>
      query.fromMs === oldStart
        ? {
            ...ZERO_TOTALS,
            inputTokens: 100_000_000,
            cachedTokens: 98_000_000,
            outputTokens: 500_000,
            totalTokens: 100_500_000,
            turnCount: 120,
          }
        : ZERO_TOTALS,
    );
    const observedCycleQuota = vi.fn(
      async (): Promise<UsageCycleObservedQuota> => ({
        usedPercent: 87.5,
        observedAtMs: observedAt,
        resetsAtMs: oldEnd,
        label: "7 天窗口",
        source: "codex-log",
      }),
    );

    const live: Record<string, ProviderUsage | null> = {
      codex: {
        fetchedAt: resetAt + 12 * MS_PER_HOUR,
        items: [
          {
            label: "7 天窗口",
            usedPercent: 1,
            resetsAt: nextEnd,
            detail: null,
          },
        ],
      },
    };

    const outcome = await syncCycleWithRollover(record, sub, live, {
      saveCycle,
      estimateCycleTokens,
      observedCycleQuota,
      locale: "zh-CN",
      nowMs: resetAt + 12 * MS_PER_HOUR,
    });

    expect(outcome.rolledOver).toBe(true);
    if (!outcome.rolledOver) throw new Error("expected rollover");
    expect(outcome.reason).toBe("earlyReset");
    expect(outcome.recoveredPercent).toBe(true);
    expect(outcome.archived.id).toBe("cyc-old");
    expect(outcome.archived.status).toBe("earlyReset");
    expect(outcome.archived.endedAtMs).toBe(resetAt);
    expect(outcome.archived.usedPercent).toBe(87.5);
    expect(outcome.archived.tokensTotal).toBe(100_500_000);
    expect(outcome.archived.note).toContain("恢复自本地日志");

    expect(outcome.current.id).toBe("cyc-new");
    expect(outcome.current.status).toBe("active");
    expect(outcome.current.periodStartMs).toBe(resetAt);
    expect(outcome.current.periodEndMs).toBe(nextEnd);
    expect(outcome.current.usedPercent).toBe(1);
    expect(outcome.current.tokensTotal).toBe(0);
    expect(savedRecords).toHaveLength(2);
  });

  test("detectCycleGaps surfaces lost intervals between latest history and earliest active cycles", () => {
    const codexSub = makeSub(
      "sub-codex",
      "codex",
      "ChatGPT / Codex",
      "chatgpt1",
    );
    const agySub = makeSub("sub-agy", "agy", "Google AI Ultra (Antigravity)");

    const codexHistStart = Date.UTC(2026, 11, 12, 4, 10, 0);
    const codexHistEnded = Date.UTC(2026, 11, 15, 18, 44, 0);
    const codexActiveStart = Date.UTC(2026, 11, 19, 22, 11, 0);

    const agyHistStart = Date.UTC(2026, 11, 6, 6, 1, 0);
    const agyHistEnd = agyHistStart + 7 * MS_PER_DAY;
    const agyActiveStart = Date.UTC(2026, 11, 20, 23, 40, 0);

    const gaps = detectCycleGaps(
      [codexSub, agySub],
      [
        makeCycle({
          id: "c-hist",
          subscriptionId: codexSub.id,
          periodStartMs: codexHistStart,
          periodEndMs: codexHistStart + 7 * MS_PER_DAY,
          endedAtMs: codexHistEnded,
          status: "earlyReset",
        }),
        makeCycle({
          id: "c-act",
          subscriptionId: codexSub.id,
          periodStartMs: codexActiveStart,
          periodEndMs: codexActiveStart + 7 * MS_PER_DAY,
          status: "active",
          usedPercent: 1,
          tokensTotal: 0,
        }),
        makeCycle({
          id: "a-hist",
          subscriptionId: agySub.id,
          providerLabel: "Antigravity",
          accountLabel: null,
          periodStartMs: agyHistStart,
          periodEndMs: agyHistEnd,
          endedAtMs: agyHistEnd,
          status: "naturalRefresh",
        }),
        makeCycle({
          id: "a-act",
          subscriptionId: agySub.id,
          providerLabel: "Antigravity",
          accountLabel: null,
          periodStartMs: agyActiveStart,
          periodEndMs: agyActiveStart + 7 * MS_PER_DAY,
          status: "active",
          usedPercent: 0,
          tokensTotal: 0,
        }),
      ],
      "zh-CN",
    );

    expect(gaps).toHaveLength(2);
    const codexGap = gaps.find((g) => g.subscription.id === codexSub.id);
    const agyGap = gaps.find((g) => g.subscription.id === agySub.id);

    expect(codexGap?.draft.status).toBe("earlyReset");
    expect(codexGap?.draft.periodStartMs).toBe(codexHistEnded);
    expect(codexGap?.draft.endedAtMs).toBe(codexActiveStart);
    expect(codexGap?.estimateEndMs).toBe(codexActiveStart);

    expect(agyGap?.draft.status).toBe("naturalRefresh");
    expect(agyGap?.draft.periodStartMs).toBe(agyHistEnd);
    expect(agyGap?.draft.periodEndMs).toBe(agyHistEnd + 7 * MS_PER_DAY);
    expect(agyGap?.estimateEndMs).toBe(agyHistEnd + 7 * MS_PER_DAY);
  });

  test("isCycleNearResetAndStale flags expired or soon-resetting stale cycles purely locally", () => {
    const start = Date.UTC(2026, 11, 13, 0, 0, 0);
    const end = start + 7 * MS_PER_DAY;
    const base = makeCycle({
      id: "c1",
      subscriptionId: "sub-1",
      periodStartMs: start,
      periodEndMs: end,
      usedPercent: 40,
      updatedAt: end - 30 * MS_PER_HOUR,
    });

    // Fresh & far from reset -> null
    expect(isCycleNearResetAndStale(base, start + 2 * MS_PER_DAY)).toBeNull();

    // Within 24h and last updated > 12h ago -> "soon"
    expect(isCycleNearResetAndStale(base, end - 6 * MS_PER_HOUR)).toBe("soon");

    // Within 24h but updated 2h ago -> null (not stale)
    expect(
      isCycleNearResetAndStale(
        { ...base, updatedAt: end - 8 * MS_PER_HOUR },
        end - 6 * MS_PER_HOUR,
      ),
    ).toBeNull();

    // Past periodEndMs -> "expired"
    expect(isCycleNearResetAndStale(base, end + MS_PER_MINUTE)).toBe("expired");
  });
});
