import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { QuotaUsageDonut } from "./QuotaUsageDonut";
import {
  buildNextCycle,
  cycleWindowHours,
  effectiveTokensFromTotals,
  formatCountdownParts,
  formatResetCountdown,
  paginate,
  parseTokenInput,
  roundPercent,
  usageLevel,
} from "./quota-cycle-utils";
import { pickLiveQuotaItem } from "./usage-shared";

afterEach(cleanup);

describe("quota cycle helpers", () => {
  test("parseTokenInput accepts digits, separators, and K/M/B suffixes", () => {
    expect(parseTokenInput("27879525")).toBe(27_879_525);
    expect(parseTokenInput("27,879,525")).toBe(27_879_525);
    expect(parseTokenInput("27.88M")).toBe(27_880_000);
    expect(parseTokenInput("533K")).toBe(533_000);
    expect(parseTokenInput("533k")).toBe(533_000);
    expect(parseTokenInput("1.2B")).toBe(1_200_000_000);
    expect(parseTokenInput("  ")).toBeNull();
    expect(parseTokenInput("abc")).toBeNull();
    expect(parseTokenInput("-5")).toBeNull();
    expect(parseTokenInput("1.2.3M")).toBeNull();
  });

  test("countdown, severity bands, rounding, and effective tokens", () => {
    expect(formatCountdownParts((3 * 24 + 3) * 3_600_000 + 120_000)).toBe(
      "3d 3h",
    );
    expect(formatCountdownParts(5 * 3_600_000 + 12 * 60_000)).toBe("5h 12m");
    expect(formatCountdownParts(61_000)).toBe("2m");
    expect(formatResetCountdown(1_000, 5_000, "zh-CN")).toEqual({
      text: "已到期",
      expired: true,
    });
    expect(formatResetCountdown(10_000 + 3_600_000, 10_000, "en")).toEqual({
      text: "Resets in 1h 0m",
      expired: false,
    });
    expect(usageLevel(59.9)).toBe("ok");
    expect(usageLevel(60)).toBe("warn");
    expect(usageLevel(84.9)).toBe("warn");
    expect(usageLevel(85)).toBe("danger");
    expect(roundPercent(94.6)).toBe(95);
    expect(roundPercent(140)).toBe(100);
    expect(
      effectiveTokensFromTotals({
        inputTokens: 1_000,
        cachedTokens: 400,
        outputTokens: 50,
      }),
    ).toBe(650);
    expect(
      effectiveTokensFromTotals({
        inputTokens: 100,
        cachedTokens: 400,
        outputTokens: 50,
      }),
    ).toBe(50);
  });

  test("paginate clamps pages and reports display ranges", () => {
    const items = Array.from({ length: 23 }, (_, i) => i);
    expect(paginate(items, 1, 10)).toMatchObject({
      pages: 3,
      from: 1,
      to: 10,
    });
    expect(paginate(items, 3, 10)).toMatchObject({ page: 3, from: 21, to: 23 });
    expect(paginate(items, 99, 10).page).toBe(3);
    expect(paginate([], 1, 10)).toMatchObject({ pages: 1, from: 0, to: 0 });
  });

  test("buildNextCycle keeps the span and resets usage", () => {
    const next = buildNextCycle(
      {
        id: "a",
        subscriptionId: "sub",
        providerLabel: "Codex",
        accountLabel: "x",
        cycleLabel: "5h",
        periodStartMs: 1_000,
        periodEndMs: 1_000 + 5 * 3_600_000,
        usedPercent: 90,
        tokensTotal: 9,
        status: "earlyReset",
        createdAt: 1,
        updatedAt: 1,
      },
      50_000,
    );
    expect(next.id).toBe("");
    expect(next.status).toBe("active");
    expect(next.periodStartMs).toBe(50_000);
    expect(next.periodEndMs).toBe(50_000 + 5 * 3_600_000);
    expect(next.usedPercent).toBeNull();
    expect(next.tokensTotal).toBe(0);
    expect(next.accountLabel).toBe("x");
  });
});

describe("QuotaUsageDonut", () => {
  test("renders rounded percent, severity level, and bilingual aria label", () => {
    const { rerender } = render(<QuotaUsageDonut percent={94.6} />);
    expect(screen.getByRole("img", { name: "使用率 95%" })).toBeTruthy();
    expect(screen.getByText("95%")).toBeTruthy();
    expect(
      document.querySelector('.quota-donut[data-level="danger"]'),
    ).not.toBeNull();

    rerender(<QuotaUsageDonut percent={70} />);
    expect(
      document.querySelector('.quota-donut[data-level="warn"]'),
    ).not.toBeNull();

    rerender(<QuotaUsageDonut percent={14} />);
    expect(
      document.querySelector('.quota-donut[data-level="ok"]'),
    ).not.toBeNull();

    rerender(<QuotaUsageDonut percent={null} />);
    expect(screen.getByRole("img", { name: "使用率未填写" })).toBeTruthy();
    expect(screen.getByText("—")).toBeTruthy();
    expect(document.querySelector(".quota-donut-arc")).toBeNull();
  });
});

test("quota sync matches 5h and weekly windows regardless of order and usage", () => {
  const sub = {
    providers: ["codex"],
    includeRemote: false,
  } as import("@braid/protocol-ts").UsageSubscription;
  const items = ["Codex · 每周", "5h 限额"].map((label, i) => ({
    label,
    usedPercent: i ? 12 : 93,
    resetsAt: null,
    detail: null,
  }));
  const usage = { codex: { items, fetchedAt: 1 } };
  expect(
    pickLiveQuotaItem(sub, usage, cycleWindowHours(5 * 3600000, ""))?.percent,
  ).toBe(12);
  items.reverse();
  expect(
    pickLiveQuotaItem(sub, usage, cycleWindowHours(7 * 86400000, ""))?.percent,
  ).toBe(93);
  items.pop();
  expect(pickLiveQuotaItem(sub, usage, 168)).toBeNull();
});
