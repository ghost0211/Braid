import type {
  ProviderUsage,
  UsageCycleObservedQuota,
  UsageCycleRecord,
  UsageSubscription,
  UsageTotals,
} from "@braid/protocol-ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type CycleGapSuggestion,
  clearDismissedCycleGapKeys,
  DISMISSED_CYCLE_GAP_STORAGE_KEY,
  detectCycleGaps,
  detectCycleRollover,
  dismissCycleGap,
  isCycleNearResetAndStale,
  loadDismissedCycleGapKeys,
  MAX_DISMISSED_CYCLE_GAPS,
  restoreDismissedCycleGap,
  syncCycleWithRollover,
  verifyCycleGaps,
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

  test("verifyCycleGaps filters pure idle gaps and keeps gaps with token/turn/observed-quota evidence", async () => {
    const agySub = makeSub("sub-agy", "agy", "Google AI Ultra (Antigravity)");
    const tokenSub = makeSub("sub-token", "codex", "Codex tokens");
    const turnSub = makeSub("sub-turn", "claude", "Claude turns");
    const observedSub = makeSub("sub-observed", "codex", "Codex observed");
    const bothSub = makeSub("sub-both", "codex", "Codex both");

    const makeGap = (
      key: string,
      subscription: UsageSubscription,
      startMs: number,
      estimateEndMs: number,
      status: "naturalRefresh" | "earlyReset",
    ): CycleGapSuggestion => {
      const periodEndMs = startMs + 7 * MS_PER_DAY;
      const draft = makeCycle({
        id: "",
        subscriptionId: subscription.id,
        providerLabel: "Antigravity",
        accountLabel: null,
        cycleLabel: "周",
        periodStartMs: startMs,
        periodEndMs,
        usedPercent: null,
        tokensTotal: 0,
        tokensEffective: null,
        tokensInput: null,
        tokensCached: null,
        tokensOutput: null,
        status,
        endedAtMs: estimateEndMs,
        createdAt: 0,
        updatedAt: 0,
      });
      return { key, subscription, draft, estimateEndMs };
    };

    // Antigravity idle window: previous cycle ended on 12/20 14:01, next real use on 12/21 07:52.
    const idleStart = new Date(2026, 11, 20, 14, 1).getTime();
    const idleEnd = new Date(2026, 11, 21, 7, 52).getTime();
    const idleGap = makeGap(
      "agy-idle",
      agySub,
      idleStart,
      idleEnd,
      "earlyReset",
    );
    const base = Date.UTC(2026, 11, 1, 0, 0, 0);
    const tokenGap = makeGap(
      "token-gap",
      tokenSub,
      base,
      base + MS_PER_DAY,
      "naturalRefresh",
    );
    const turnGap = makeGap(
      "turn-gap",
      turnSub,
      base + 10 * MS_PER_DAY,
      base + 11 * MS_PER_DAY,
      "naturalRefresh",
    );
    const observedGap = makeGap(
      "observed-gap",
      observedSub,
      base + 20 * MS_PER_DAY,
      base + 21 * MS_PER_DAY,
      "naturalRefresh",
    );
    const bothGap = makeGap(
      "both-gap",
      bothSub,
      base + 30 * MS_PER_DAY,
      base + 31 * MS_PER_DAY,
      "naturalRefresh",
    );

    const estimateCycleTokens = vi.fn(async (query) => {
      if (query.subscriptionId === tokenSub.id) {
        return {
          ...ZERO_TOTALS,
          totalTokens: 1_200_000,
          inputTokens: 1_000_000,
          outputTokens: 200_000,
          turnCount: 18,
        };
      }
      if (query.subscriptionId === turnSub.id) {
        return { ...ZERO_TOTALS, turnCount: 4 };
      }
      if (query.subscriptionId === bothSub.id) {
        return { ...ZERO_TOTALS, totalTokens: 9_500, turnCount: 2 };
      }
      return ZERO_TOTALS;
    });
    const observedCycleQuota = vi.fn(async (query) => {
      if (query.subscriptionId === observedSub.id) {
        return {
          usedPercent: 35,
          observedAtMs: base + 20 * MS_PER_DAY + MS_PER_HOUR,
          resetsAtMs: null,
          label: "7 天窗口",
          source: "codex-log",
        };
      }
      if (query.subscriptionId === bothSub.id) {
        return {
          usedPercent: 42.5,
          observedAtMs: base + 30 * MS_PER_DAY + MS_PER_HOUR,
          resetsAtMs: null,
          label: "7 天窗口",
          source: "codex-log",
        };
      }
      return null;
    });

    const result = await verifyCycleGaps(
      [idleGap, tokenGap, turnGap, observedGap, bothGap],
      { estimateCycleTokens, observedCycleQuota },
    );

    expect(result.map((gap) => gap.key)).toEqual([
      "token-gap",
      "turn-gap",
      "observed-gap",
      "both-gap",
    ]);
    expect(result.find((gap) => gap.key === "token-gap")?.evidence).toEqual({
      totalTokens: 1_200_000,
      turnCount: 18,
      observedUsedPercent: null,
    });
    expect(result.find((gap) => gap.key === "turn-gap")?.evidence).toEqual({
      totalTokens: 0,
      turnCount: 4,
      observedUsedPercent: null,
    });
    expect(result.find((gap) => gap.key === "observed-gap")?.evidence).toEqual({
      totalTokens: 0,
      turnCount: 0,
      observedUsedPercent: 35,
    });
    expect(result.find((gap) => gap.key === "both-gap")?.evidence).toEqual({
      totalTokens: 9_500,
      turnCount: 2,
      observedUsedPercent: 42.5,
    });

    expect(estimateCycleTokens).toHaveBeenCalledTimes(5);
    expect(observedCycleQuota).toHaveBeenCalledTimes(5);
    expect(estimateCycleTokens).toHaveBeenCalledWith({
      subscriptionId: agySub.id,
      fromMs: idleStart,
      toMs: idleEnd,
      includeExternalLogs: true,
    });
    expect(observedCycleQuota).toHaveBeenCalledWith({
      subscriptionId: agySub.id,
      fromMs: idleStart,
      toMs: idleEnd,
      includeExternalLogs: true,
      windowHours: 168,
    });
  });

  test("verifyCycleGaps conservatively keeps only the candidate whose local query fails", async () => {
    const sub = makeSub("sub-fail", "codex", "Codex fail");
    const okSub = makeSub("sub-ok", "codex", "Codex ok");
    const start = Date.UTC(2026, 11, 2, 0, 0, 0);
    const makeGap = (
      key: string,
      subscription: UsageSubscription,
      offsetDays: number,
    ): CycleGapSuggestion => {
      const periodEndMs = start + (offsetDays + 7) * MS_PER_DAY;
      return {
        key,
        subscription,
        estimateEndMs: periodEndMs,
        draft: makeCycle({
          id: "",
          subscriptionId: subscription.id,
          providerLabel: "Codex",
          periodStartMs: start + offsetDays * MS_PER_DAY,
          periodEndMs,
          usedPercent: null,
          tokensTotal: 0,
          status: "naturalRefresh",
          endedAtMs: periodEndMs,
        }),
      };
    };
    const failingGap = makeGap("failing-gap", sub, 0);
    const healthyGap = makeGap("healthy-gap", okSub, 20);

    const result = await verifyCycleGaps([failingGap, healthyGap], {
      estimateCycleTokens: vi.fn(async (query) => {
        if (query.subscriptionId === sub.id) {
          throw new Error("local estimate failed");
        }
        return { ...ZERO_TOTALS, totalTokens: 4_200, turnCount: 2 };
      }),
      observedCycleQuota: vi.fn(async () => null),
    });

    expect(result.map((gap) => gap.key)).toEqual([
      "failing-gap",
      "healthy-gap",
    ]);
    expect(result[0]?.verificationFailed).toBe(true);
    expect(result[0]?.evidence).toEqual({
      totalTokens: 0,
      turnCount: 0,
      observedUsedPercent: null,
    });
    expect(result[1]?.verificationFailed).toBeUndefined();
    expect(result[1]?.evidence).toEqual({
      totalTokens: 4_200,
      turnCount: 2,
      observedUsedPercent: null,
    });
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

describe("cycle gap dismissal persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test("persists dismissed gap keys with corrupt-JSON fallback, cap cleanup, and restore", () => {
    localStorage.setItem(DISMISSED_CYCLE_GAP_STORAGE_KEY, "{broken json");
    expect(loadDismissedCycleGapKeys()).toEqual([]);

    expect(dismissCycleGap(" gap-1 ")).toEqual(["gap-1"]);
    expect(dismissCycleGap("gap-2")).toEqual(["gap-1", "gap-2"]);
    expect(dismissCycleGap("gap-1")).toEqual(["gap-1", "gap-2"]);
    expect(loadDismissedCycleGapKeys()).toEqual(["gap-1", "gap-2"]);

    expect(restoreDismissedCycleGap("gap-1")).toEqual(["gap-2"]);
    expect(loadDismissedCycleGapKeys()).toEqual(["gap-2"]);

    localStorage.setItem(
      DISMISSED_CYCLE_GAP_STORAGE_KEY,
      JSON.stringify({ invalid: "shape" }),
    );
    expect(loadDismissedCycleGapKeys()).toEqual([]);

    for (let i = 0; i < MAX_DISMISSED_CYCLE_GAPS + 12; i += 1) {
      dismissCycleGap(`bulk-${i}`);
    }
    const capped = loadDismissedCycleGapKeys();
    expect(capped).toHaveLength(MAX_DISMISSED_CYCLE_GAPS);
    expect(capped.at(-1)).toBe(`bulk-${MAX_DISMISSED_CYCLE_GAPS + 11}`);
    expect(capped).not.toContain("bulk-0");

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage denied");
    });
    expect(loadDismissedCycleGapKeys()).toEqual([]);
    vi.restoreAllMocks();

    expect(clearDismissedCycleGapKeys()).toEqual([]);
    expect(loadDismissedCycleGapKeys()).toEqual([]);
    expect(localStorage.getItem(DISMISSED_CYCLE_GAP_STORAGE_KEY)).toBeNull();
  });
});
