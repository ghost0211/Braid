import type {
  UsageCycleObservedQuota,
  UsageCycleRecord,
  UsageCycleTokenEstimateQuery,
  UsageSubscription,
  UsageTotals,
} from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { useSettingsStore } from "../../stores/settings";
import { useUsageAnalyticsStore } from "../../stores/usage-analytics";
import { HistoryCyclesSection } from "./QuotaCycleSections";
import {
  type CycleGapSuggestion,
  detectCycleGaps,
  loadDismissedCycleGapKeys,
} from "./quota-cycle-rollover";
import { MS_PER_DAY, MS_PER_HOUR } from "./quota-cycle-utils";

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

const originalEstimate = useUsageAnalyticsStore.getState().estimateCycleTokens;
const originalObserved = useUsageAnalyticsStore.getState().observedCycleQuota;

function makeSub(): UsageSubscription {
  return {
    id: "sub-gap-agy",
    name: "Google AI Ultra (Antigravity)",
    billingCycle: "weekly",
    customCycleDays: null,
    customCycleHours: null,
    cycleAnchorDay: 1,
    feeAmount: 0,
    currency: "USD",
    providers: ["agy"],
    modelPatterns: [],
    includeRemote: true,
    enabled: true,
    accountLabel: "idle-acct",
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
    providerLabel: "Antigravity",
    accountLabel: "idle-acct",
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

function makeGapFixture(): {
  subscription: UsageSubscription;
  historyCycles: UsageCycleRecord[];
  gaps: CycleGapSuggestion[];
} {
  const subscription = makeSub();
  const historyStart = Date.UTC(2026, 11, 13, 6, 1, 0);
  const historyEnd = historyStart + 7 * MS_PER_DAY;
  const activeStart = historyEnd + 17 * MS_PER_HOUR + 51 * 60_000;
  const historyCycle = makeCycle({
    id: "cyc-gap-hist",
    subscriptionId: subscription.id,
    periodStartMs: historyStart,
    periodEndMs: historyEnd,
    status: "naturalRefresh",
    endedAtMs: historyEnd,
  });
  const activeCycle = makeCycle({
    id: "cyc-gap-active",
    subscriptionId: subscription.id,
    periodStartMs: activeStart,
    periodEndMs: activeStart + 7 * MS_PER_DAY,
    status: "active",
    usedPercent: 0,
    tokensTotal: 0,
  });
  return {
    subscription,
    historyCycles: [historyCycle],
    gaps: detectCycleGaps([subscription], [historyCycle, activeCycle], "zh-CN"),
  };
}

function renderHistory(
  fixture: ReturnType<typeof makeGapFixture>,
  onBackfillGap = vi.fn(),
) {
  return render(
    <TooltipProvider>
      <HistoryCyclesSection
        cycles={fixture.historyCycles}
        subscriptions={[fixture.subscription]}
        gaps={fixture.gaps}
        onBackfillGap={onBackfillGap}
        onAddHistory={() => undefined}
        onEditCycle={() => undefined}
        onDeleteCycle={() => undefined}
      />
    </TooltipProvider>,
  );
}

function stubVerification(handlers: {
  estimate: (query: UsageCycleTokenEstimateQuery) => Promise<UsageTotals>;
  observed: (
    query: UsageCycleTokenEstimateQuery,
  ) => Promise<UsageCycleObservedQuota | null>;
}) {
  const estimateCycleTokens = vi.fn(handlers.estimate);
  const observedCycleQuota = vi.fn(handlers.observed);
  useUsageAnalyticsStore.setState({
    estimateCycleTokens,
    observedCycleQuota,
  });
  return { estimateCycleTokens, observedCycleQuota };
}

describe("HistoryCyclesSection verified cycle gaps", () => {
  beforeEach(async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    localStorage.clear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
  });

  afterEach(async () => {
    cleanup();
    useUsageAnalyticsStore.setState({
      estimateCycleTokens: originalEstimate,
      observedCycleQuota: originalObserved,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
  });

  test("never flashes unverified gaps and filters pure idle gaps with zero evidence", async () => {
    let resolveEstimate!: (value: UsageTotals) => void;
    let resolveObserved!: (value: UsageCycleObservedQuota | null) => void;
    const { estimateCycleTokens, observedCycleQuota } = stubVerification({
      estimate: () =>
        new Promise<UsageTotals>((resolve) => {
          resolveEstimate = resolve;
        }),
      observed: () =>
        new Promise<UsageCycleObservedQuota | null>((resolve) => {
          resolveObserved = resolve;
        }),
    });
    const fixture = makeGapFixture();
    expect(fixture.gaps).toHaveLength(1);

    renderHistory(fixture);

    // Verification is still pending: neither a stale nor an unverified banner may render.
    expect(
      screen.queryByRole("region", { name: /未记录的周期空档/ }),
    ).toBeNull();
    expect(screen.queryByText(/未记录的周期空档/)).toBeNull();
    expect(screen.queryByTestId("cycle-gap-item")).toBeNull();

    await waitFor(() => expect(estimateCycleTokens).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(observedCycleQuota).toHaveBeenCalledTimes(1));
    expect(
      screen.queryByRole("region", { name: /未记录的周期空档/ }),
    ).toBeNull();

    await act(async () => {
      resolveEstimate(ZERO_TOTALS);
      resolveObserved(null);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.queryByRole("region", { name: /未记录的周期空档/ }),
    ).toBeNull();
    expect(screen.queryByTestId("cycle-gap-item")).toBeNull();
    expect(screen.queryByText(/恢复已忽略空档/)).toBeNull();
  });

  test("shows verified evidence, backfills, persists dismissal, and restores dismissed gaps", async () => {
    const { estimateCycleTokens } = stubVerification({
      estimate: async () => ({
        ...ZERO_TOTALS,
        totalTokens: 1_200_000,
        inputTokens: 1_000_000,
        outputTokens: 200_000,
        turnCount: 18,
      }),
      observed: async () => ({
        usedPercent: 35,
        observedAtMs: Date.now(),
        resetsAtMs: null,
        label: "7 天窗口",
        source: "local-log",
      }),
    });
    const fixture = makeGapFixture();
    const gap = fixture.gaps[0];
    if (!gap) throw new Error("expected gap fixture");
    const onBackfillGap = vi.fn();
    const view = renderHistory(fixture, onBackfillGap);
    expect(screen.queryByTestId("cycle-gap-item")).toBeNull();

    const banner = await screen.findByRole("region", {
      name: /未记录的周期空档/,
    });
    expect(
      within(banner).getByText(/本地日志：1\.2M tokens · 18 轮/),
    ).toBeTruthy();
    expect(within(banner).getByText("已观测 35%")).toBeTruthy();

    fireEvent.click(within(banner).getByRole("button", { name: "一键补录" }));
    expect(onBackfillGap).toHaveBeenCalledWith(
      expect.objectContaining({
        key: gap.key,
        evidence: {
          totalTokens: 1_200_000,
          turnCount: 18,
          observedUsedPercent: 35,
        },
      }),
    );

    fireEvent.click(within(banner).getByRole("button", { name: "忽略" }));
    expect(
      screen.queryByRole("region", { name: /未记录的周期空档/ }),
    ).toBeNull();
    expect(loadDismissedCycleGapKeys()).toEqual([gap.key]);
    expect(
      screen.getByRole("button", { name: "恢复已忽略空档（1）" }),
    ).toBeTruthy();

    // Reload: persisted dismissal still hides the verified gap, while restore brings it back.
    view.unmount();
    renderHistory(fixture, onBackfillGap);
    await waitFor(() => expect(estimateCycleTokens).toHaveBeenCalledTimes(2));
    const restoreButton = await screen.findByRole("button", {
      name: "恢复已忽略空档（1）",
    });
    expect(
      screen.queryByRole("region", { name: /未记录的周期空档/ }),
    ).toBeNull();

    fireEvent.click(restoreButton);
    const restoredBanner = await screen.findByRole("region", {
      name: /未记录的周期空档/,
    });
    expect(
      within(restoredBanner).getByText(/本地日志：1\.2M tokens · 18 轮/),
    ).toBeTruthy();
    expect(loadDismissedCycleGapKeys()).toEqual([]);
    expect(screen.queryByRole("button", { name: /恢复已忽略空档/ })).toBeNull();
  });

  test("conservatively keeps a gap with a fallback note when local verification errors", async () => {
    stubVerification({
      estimate: async () => {
        throw new Error("estimate boom");
      },
      observed: async () => null,
    });
    const fixture = makeGapFixture();
    renderHistory(fixture);

    const banner = await screen.findByRole("region", {
      name: /未记录的周期空档/,
    });
    expect(within(banner).getByText("本地核验不可用，已保守保留")).toBeTruthy();
  });

  test("quota-cycle-gaps.css uses only tokens.css color variables", async () => {
    const fsModName = "node:fs";
    const fsMod = (await import(/* @vite-ignore */ fsModName)) as {
      readFileSync(filePath: string, encoding: string): string;
    };
    const css = fsMod.readFileSync(
      "src/features/usage/quota-cycle-gaps.css",
      "utf8",
    );
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\s*\(/i);
    expect(stripped).not.toMatch(/\bhsla?\s*\(/i);
    expect(stripped).toContain("var(--bg-subtle)");
    expect(stripped).toContain("var(--text-secondary)");
    expect(stripped).toContain("var(--status-approval-text)");
  });
});
