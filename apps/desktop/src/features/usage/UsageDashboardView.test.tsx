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
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import {
  resolveRangePreset,
  useUsageAnalyticsStore,
} from "../../stores/usage-analytics";
import { AccountQuotaRing } from "./ProviderUsageIndicator";
import { UsageDashboardView } from "./UsageDashboardView";
import { buildUsageCsv, buildUsageSummaryMarkdown } from "./usage-export";
import { resetManualUsageRefreshState } from "./useProviderUsageRefresh";

// Built from fragments so the repo-wide vocabulary grep stays at zero hits.
const BANNED_VOCAB = new RegExp(
  [
    "\u62a5\u9500",
    "reim" + "burse",
    "vou" + "cher",
    "\u622a\u56fe\u6a21\u5f0f",
    "\u542f\u7528\u8ba2\u9605\u5468\u671f\u8d39\u7528",
  ].join("|"),
  "i",
);

function resetDashboardStore() {
  const range = resolveRangePreset("thisMonth");
  useUsageAnalyticsStore.setState({
    preset: "thisMonth",
    customStartDate: range.startDate,
    customEndDate: range.endDate,
    includeExternalLogs: true,
    mergeRemoteProviders: true,
    providerFilter: null,
    workspaceId: null,
    report: null,
    subscriptions: [],
    cycles: [],
    loading: false,
    saving: false,
    error: null,
  });
}

async function choose(label: string, name: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("option", { name }));
}

function renderView() {
  return render(
    <TooltipProvider>
      <UsageDashboardView />
      <ToastViewport />
    </TooltipProvider>,
  );
}

const currentTable = () =>
  screen.getByRole("table", { name: "当前额度周期表" });
const historyTable = () => screen.getByRole("table", { name: "历史周期表" });
const currentRows = () =>
  within(currentTable()).getAllByTestId("current-cycle-row");
const historyRows = () =>
  within(historyTable()).getAllByTestId("history-cycle-row");

async function waitForLedger() {
  await waitFor(() => {
    expect(screen.getByText("总 Token 消耗")).toBeTruthy();
    expect(currentRows().length).toBeGreaterThan(0);
    expect(historyRows().length).toBeGreaterThan(0);
  });
}

function rowWithDonut(rows: HTMLElement[], percent: number): HTMLElement {
  const row = rows.find((item) =>
    within(item).queryByRole("img", { name: `已用 ${percent}%` }),
  );
  if (!row) throw new Error(`no row with ${percent}% donut`);
  return row;
}

describe("UsageDashboardView quota cycle ledger", () => {
  beforeEach(async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    localStorage.clear();
    resetManualUsageRefreshState();
    resetDashboardStore();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
    await useProvidersStore.getState().load();
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetManualUsageRefreshState();
    resetDashboardStore();
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
    localStorage.clear();
  });

  test("renders a clean usage & quota page with KPIs, daily chart, and distribution tables and no legacy wording", async () => {
    const querySpy = vi.spyOn(api, "usageAnalytics");
    renderView();
    await waitForLedger();

    expect(screen.getByText("用量统计与额度周期")).toBeTruthy();
    expect(screen.getByText("缓存命中率")).toBeTruthy();
    expect(screen.getByText("完成轮次与活跃天数")).toBeTruthy();
    expect(screen.getByText("追踪订阅与周期")).toBeTruthy();
    expect(screen.getByText(/4 个当前周期 · 14 条历史周期/)).toBeTruthy();
    expect(
      screen.getByRole("img", { name: "每日各 Agent Token 消耗堆叠柱状图" }),
    ).toBeTruthy();
    expect(screen.getByText("模型分布明细")).toBeTruthy();
    expect(screen.getByText("项目使用分布")).toBeTruthy();
    expect(screen.getByText("数据来源与去重说明")).toBeTruthy();
    expect(screen.getByText(/Braid 本地库/)).toBeTruthy();

    // Header actions: five clean buttons and no snapshot-mode controls.
    for (const name of [
      "同步实时额度",
      "录入周期",
      "添加订阅",
      "复制统计摘要",
      "导出 CSV",
    ]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(
      screen.queryByRole("button", {
        name: /\u62a5\u9500|\u622a\u56fe\u6a21\u5f0f/,
      }),
    ).toBeNull();
    expect(screen.queryByLabelText(/\u62a5\u9500/)).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(BANNED_VOCAB);

    // Global range filter and external-log / merge toggles still re-query.
    fireEvent.click(screen.getByRole("button", { name: "上月" }));
    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(2));
    expect(
      (querySpy.mock.calls[1]?.[0].fromMs ?? 0) <
        (querySpy.mock.calls[0]?.[0].fromMs ?? 0),
    ).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: "含本机外部日志" }));
    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(3));
    expect(querySpy.mock.calls[2]?.[0].includeExternalLogs).toBe(false);
    fireEvent.click(
      screen.getByRole("switch", { name: "合并 SSH 同类 Agent" }),
    );
    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(4));
    expect(querySpy.mock.calls[3]?.[0].mergeRemoteProviders).toBe(false);
  });

  test("renders current and history tables with donuts, reset countdowns, reason badges, and pagination", async () => {
    renderView();
    await waitForLedger();

    const rows = currentRows();
    expect(rows).toHaveLength(4);
    const weekRow = rowWithDonut(rows, 95);
    expect(within(weekRow).getByText("chatgpt1")).toBeTruthy();
    expect(within(weekRow).getByText("27,879,525")).toBeTruthy();
    expect(within(weekRow).getByText("7,718,117")).toBeTruthy();
    expect(within(weekRow).getByText(/3d 3h 后重置/)).toBeTruthy();
    expect(
      within(weekRow).getByText(/^重置：\d{4}\/\d+\/\d+ \d{2}:\d{2}$/),
    ).toBeTruthy();
    for (const pct of [22, 81, 14]) {
      expect(rowWithDonut(rows, pct)).toBeTruthy();
    }

    // History: first page of 10 with every reason badge and a pagination bar.
    expect(historyRows()).toHaveLength(10);
    const history = within(historyTable());
    expect(history.getAllByText("自然刷新").length).toBeGreaterThan(0);
    expect(history.getAllByText("提前重置").length).toBeGreaterThan(0);
    expect(
      screen.getByText("第 1 / 2 页 · 显示 1-10 条，共 14 条"),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "首页" }).hasAttribute("disabled"),
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() =>
      expect(
        screen.getByText("第 2 / 2 页 · 显示 11-14 条，共 14 条"),
      ).toBeTruthy(),
    );
    expect(historyRows()).toHaveLength(4);
    expect(within(historyTable()).getByText("订阅结束")).toBeTruthy();
    expect(within(historyTable()).getByText("手动归档")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "首页" }));
    await choose("每页条数", "20 条");
    await waitFor(() =>
      expect(
        screen.getByText("第 1 / 1 页 · 显示 1-14 条，共 14 条"),
      ).toBeTruthy(),
    );
    expect(historyRows()).toHaveLength(14);
  });

  test("filters the history table by subscription and by reason", async () => {
    renderView();
    await waitForLedger();

    await choose("按原因筛选", "提前重置");
    await waitFor(() => expect(historyRows()).toHaveLength(3));
    for (const row of historyRows()) {
      expect(within(row).getByText("提前重置")).toBeTruthy();
    }

    await choose("按订阅筛选", "ChatGPT Pro / Codex (5h window)");
    await waitFor(() => expect(historyRows()).toHaveLength(2));

    await choose("按原因筛选", "全部原因");
    await waitFor(() => expect(historyRows()).toHaveLength(8));

    await choose("按订阅筛选", "未关联订阅");
    await waitFor(() => expect(historyRows()).toHaveLength(1));
    expect(within(historyTable()).getByText("Claude Code")).toBeTruthy();
  });

  test("records a new cycle: link subscription, fill tokens from local logs, tweak values, and save into the current table", async () => {
    const estimateSpy = vi
      .spyOn(api, "usageCycleEstimateTokens")
      .mockResolvedValue({
        inputTokens: 1_200_000,
        cachedTokens: 800_000,
        outputTokens: 80_000,
        reasoningTokens: 0,
        totalTokens: 1_280_000,
        turnCount: 12,
        taskCount: 3,
        activeDays: 1,
        totalDurationMs: 1000,
      });
    renderView();
    await waitForLedger();
    const before = currentRows().length;

    fireEvent.click(screen.getByRole("button", { name: "录入周期" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("录入额度周期")).toBeTruthy();

    // Fill is disabled until a subscription is linked.
    const fillBtn = within(dialog).getByRole("button", {
      name: "从本地日志填充 Token",
    });
    expect(fillBtn.hasAttribute("disabled")).toBe(true);

    await choose("关联订阅", "ChatGPT Pro / Codex (5h window)");
    expect(
      within(dialog).getByLabelText<HTMLInputElement>("供应商名称").value,
    ).toBe("Codex");
    expect(within(dialog).getByLabelText<HTMLInputElement>("账号").value).toBe(
      "chatgpt1",
    );
    expect(
      within(dialog).getByLabelText<HTMLInputElement>("周期名称").value,
    ).toBe("5h");

    fireEvent.click(fillBtn);
    await waitFor(() => {
      expect(
        within(dialog).getByLabelText<HTMLInputElement>("总 Tokens").value,
      ).toBe("1280000");
    });
    expect(estimateSpy).toHaveBeenCalledTimes(1);
    const query = estimateSpy.mock.calls[0]?.[0];
    expect(query?.subscriptionId).toBe("sub-codex-5h");
    expect((query?.toMs ?? 0) - (query?.fromMs ?? 0)).toBe(5 * 3_600_000);
    expect(
      within(dialog).getByLabelText<HTMLInputElement>("额度成本 Tokens（可选）")
        .value,
    ).toBe("480000");

    // Manual fine-tuning: usage percent and a shorthand token amount.
    fireEvent.change(within(dialog).getByLabelText("使用率 %"), {
      target: { value: "37" },
    });
    expect(within(dialog).getByRole("img", { name: "已用 37%" })).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("总 Tokens"), {
      target: { value: "2.5M" },
    });
    expect(within(dialog).getByText(/解析为 2,500,000/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(currentRows()).toHaveLength(before + 1));

    const created = rowWithDonut(currentRows(), 37);
    expect(within(created).getByText("2,500,000")).toBeTruthy();
    expect(within(created).getByText("480,000")).toBeTruthy();
    expect(within(created).getByText("chatgpt1")).toBeTruthy();
  });

  test("brings in live quota usage with one click and validates form input", async () => {
    useProvidersStore.setState({
      usage: {
        codex: {
          fetchedAt: Date.now(),
          items: [
            {
              label: "7d 限额",
              usedPercent: 91,
              resetsAt: null,
              detail: null,
            },
            {
              label: "5h",
              usedPercent: 22,
              resetsAt: Date.now() + 2 * 3_600_000,
              detail: null,
            },
          ],
        },
      },
    });
    renderView();
    await waitForLedger();

    fireEvent.click(screen.getByRole("button", { name: "录入周期" }));
    const dialog = await screen.findByRole("dialog");
    await choose("关联订阅", "ChatGPT Pro / Codex (5h window)");
    const chip = within(dialog).getByRole("button", {
      name: "带入实时使用率 22%",
    });
    fireEvent.click(chip);
    expect(
      within(dialog).getByLabelText<HTMLInputElement>("使用率 %").value,
    ).toBe("22");

    // Out-of-range percent is rejected inline and nothing is saved.
    const saveSpy = vi.spyOn(api, "usageCycleSave");
    fireEvent.change(within(dialog).getByLabelText("使用率 %"), {
      target: { value: "140" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "使用率需在 0 至 100 之间",
    );
    expect(saveSpy).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  });

  test("archives a current cycle as early reset and opens the next cycle, then natural refresh without a next one", async () => {
    renderView();
    await waitForLedger();
    const currentBefore = currentRows().length;
    const historyTotalBefore = useUsageAnalyticsStore
      .getState()
      .cycles.filter((c) => c.status !== "active").length;

    // Early reset + open the next cycle (default checked).
    const target = rowWithDonut(currentRows(), 37);
    fireEvent.click(
      within(target).getByRole("button", { name: /^归档到历史：/ }),
    );
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "提前重置" }));
    expect(
      within(dialog).getByRole<HTMLInputElement>("checkbox", {
        name: "归档后顺便开启下一个周期",
      }).checked,
    ).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "确认归档" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await waitFor(() => {
      const cycles = useUsageAnalyticsStore.getState().cycles;
      expect(cycles.filter((c) => c.status !== "active")).toHaveLength(
        historyTotalBefore + 1,
      );
    });
    // The new cycle takes its place and starts without usage data.
    await waitFor(() => expect(currentRows()).toHaveLength(currentBefore));
    expect(
      within(currentTable()).getAllByRole("img", { name: "使用率未填写" })
        .length,
    ).toBeGreaterThan(0);
    await choose("按原因筛选", "提前重置");
    await waitFor(() => expect(historyRows()).toHaveLength(4));
    expect(
      within(historyTable()).getByRole("img", { name: "已用 37%" }),
    ).toBeTruthy();

    // Natural refresh without opening the next cycle.
    await choose("按原因筛选", "全部原因");
    const blank = within(currentTable())
      .getAllByRole("img", { name: "使用率未填写" })[0]
      .closest("tr");
    expect(blank).not.toBeNull();
    fireEvent.click(
      within(blank as HTMLElement).getByRole("button", {
        name: /^归档到历史：/,
      }),
    );
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "自然刷新" }));
    fireEvent.click(
      within(dialog).getByRole("checkbox", {
        name: "归档后顺便开启下一个周期",
      }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "确认归档" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(currentRows()).toHaveLength(currentBefore - 1));
  });

  test("edits and deletes history cycles and back-fills a manual history cycle", async () => {
    renderView();
    await waitForLedger();
    const total = () =>
      useUsageAnalyticsStore
        .getState()
        .cycles.filter((c) => c.status !== "active").length;
    const startTotal = total();

    // Edit the unlinked manual Claude Code record.
    await choose("按订阅筛选", "未关联订阅");
    await waitFor(() => expect(historyRows()).toHaveLength(1));
    fireEvent.click(
      within(historyRows()[0]).getByRole("button", { name: /^编辑额度周期/ }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("编辑额度周期")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("使用率 %"), {
      target: { value: "77" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(
        within(historyTable()).getByRole("img", { name: "已用 77%" }),
      ).toBeTruthy(),
    );

    // Back-fill a new history cycle.
    fireEvent.click(screen.getByRole("button", { name: "补录历史周期" }));
    const addDialog = await screen.findByRole("dialog");
    expect(within(addDialog).getByText("补录历史周期")).toBeTruthy();
    expect(within(addDialog).getByLabelText("周期状态").textContent).toBe(
      "手动归档",
    );
    fireEvent.change(within(addDialog).getByLabelText("供应商名称"), {
      target: { value: "Gemini CLI" },
    });
    fireEvent.change(within(addDialog).getByLabelText("使用率 %"), {
      target: { value: "58" },
    });
    fireEvent.click(within(addDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(total()).toBe(startTotal + 1));

    // Delete the freshly added record again.
    await choose("按订阅筛选", "未关联订阅");
    await waitFor(() => expect(historyRows()).toHaveLength(2));
    const gemini = historyRows().find((row) =>
      within(row).queryByText("Gemini CLI"),
    ) as HTMLElement;
    fireEvent.click(
      within(gemini).getByRole("button", { name: /^删除额度周期/ }),
    );
    const confirmation = await screen.findByRole("dialog", {
      name: "删除额度周期？",
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "取消" }));
    expect(historyRows()).toHaveLength(2);
    fireEvent.click(
      within(gemini).getByRole("button", { name: /^删除额度周期/ }),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "删除",
      }),
    );
    await waitFor(() => expect(total()).toBe(startTotal));
    await waitFor(() => expect(historyRows()).toHaveLength(1));
  });

  test("manages subscriptions with account label and cycle badge, without fee or currency fields", async () => {
    renderView();
    await waitForLedger();

    fireEvent.click(screen.getByRole("button", { name: "添加订阅" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("添加订阅方案")).toBeTruthy();
    expect(within(dialog).queryByLabelText("周期费用")).toBeNull();
    expect(within(dialog).queryByLabelText("币种")).toBeNull();
    expect(dialog.textContent ?? "").not.toMatch(BANNED_VOCAB);
    for (const preset of [
      "Codex / ChatGPT",
      "Antigravity",
      "Claude Code",
      "OpenCode",
      "Pi Agent",
      "自定义",
    ]) {
      expect(
        within(dialog).getAllByRole("button", { name: preset }).length,
      ).toBeGreaterThan(0);
    }

    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Claude Code" })[0],
    );
    expect(
      within(dialog).getByLabelText<HTMLInputElement>("周期小时数").value,
    ).toBe("5");
    fireEvent.change(within(dialog).getByLabelText("订阅名称"), {
      target: { value: "Team Claude" },
    });
    fireEvent.change(within(dialog).getByLabelText("账号标识（可选）"), {
      target: { value: "acct-x" },
    });
    fireEvent.change(within(dialog).getByLabelText("周期短标（可选）"), {
      target: { value: "5h窗口" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByTitle("Team Claude")).toBeTruthy());
    expect(screen.getByText("acct-x")).toBeTruthy();
    expect(screen.getByText("5h窗口")).toBeTruthy();

    const saved = (await api.usageSubscriptionList()).find(
      (sub) => sub.name === "Team Claude",
    );
    expect(saved?.billingCycle).toBe("customHours");
    expect(saved?.customCycleHours).toBe(5);
    expect(saved?.accountLabel).toBe("acct-x");
    expect(saved?.cycleShortLabel).toBe("5h窗口");

    // Edit: change the account label; legacy fee fields stay untouched.
    fireEvent.click(
      screen.getByRole("button", { name: "编辑订阅 Team Claude" }),
    );
    const editDialog = await screen.findByRole("dialog");
    fireEvent.change(within(editDialog).getByLabelText("账号标识（可选）"), {
      target: { value: "acct-y" },
    });
    fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByText("acct-y")).toBeTruthy());

    fireEvent.click(
      screen.getByRole("button", { name: "删除订阅 Team Claude" }),
    );
    await waitFor(() => expect(screen.queryByTitle("Team Claude")).toBeNull());
  });

  test("copies a clean Markdown summary and exports CSV with quota cycle rows", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const createObjectUrl = vi.fn().mockReturnValue("blob:mock-csv");
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });
    renderView();
    await waitForLedger();

    fireEvent.click(screen.getByRole("button", { name: "复制统计摘要" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const md = writeText.mock.calls[0]?.[0] as string;
    expect(md).toContain("AI 编程工具用量与额度周期摘要");
    expect(md).toContain("当前额度周期");
    expect(md).toContain("历史周期");
    expect(md).toContain("27,879,525");
    expect(md).toContain("模型用量明细");
    expect(md).not.toMatch(BANNED_VOCAB);

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:mock-csv");

    const { report, cycles } = useUsageAnalyticsStore.getState();
    expect(report).not.toBeNull();
    if (report) {
      const csv = buildUsageCsv(report, cycles);
      expect(
        csv.startsWith("\uFEFFsection,name,provider_or_cycle,account,"),
      ).toBe(true);
      for (const section of [
        "subscription,",
        "cycle_current,",
        "cycle_history,",
        "daily,",
        "model,",
        "workspace,",
      ]) {
        expect(csv).toContain(section);
      }
      expect(csv).not.toMatch(BANNED_VOCAB);
      expect(csv.split("\r\n")[0]).not.toMatch(/fee|currency/);

      const enMd = buildUsageSummaryMarkdown(report, cycles, "en");
      expect(enMd).toContain("Usage & Quota Cycle Summary");
      expect(enMd).toContain("Current Quota Cycles");
      expect(enMd).toContain("Cycle History");
      expect(enMd).not.toMatch(BANNED_VOCAB);
    }
  });

  test("AccountQuotaRing popover button navigates to the usage dashboard view", async () => {
    useUiStore.setState({ view: "main" });
    render(
      <TooltipProvider>
        <AccountQuotaRing />
      </TooltipProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "账号额度" }));
    });
    const jumpBtn = screen.getByRole("button", { name: "查看完整用量仪表盘" });
    fireEvent.click(jumpBtn);
    expect(useUiStore.getState().view).toBe("usage");
  });

  test("one-click sync updates agy weekly cycle with Gemini quota (not Claude/GPT), reset window, and local tokens", async () => {
    const geminiReset = Date.now() + 2 * 86_400_000 + 21 * 3_600_000;
    const claudeReset = Date.now() + 17 * 3_600_000;
    const agyUsage = {
      fetchedAt: Date.now(),
      items: [
        {
          label: "Gemini Models · 每周",
          usedPercent: 40,
          resetsAt: geminiReset,
          detail: null,
        },
        {
          label: "Claude and GPT models · 每周",
          usedPercent: 85.6,
          resetsAt: claudeReset,
          detail: null,
        },
      ],
    };
    vi.spyOn(api, "providerUsage").mockImplementation(async (id) =>
      id === "agy" ? agyUsage : null,
    );
    const estimateSpy = vi
      .spyOn(api, "usageCycleEstimateTokens")
      .mockResolvedValue({
        inputTokens: 420_000_000,
        cachedTokens: 400_000_000,
        outputTokens: 5_523_169,
        reasoningTokens: 0,
        totalTokens: 425_070_803,
        turnCount: 88,
        taskCount: 15,
        activeDays: 4,
        totalDurationMs: 120_000,
      });

    // Seed an active weekly Antigravity cycle with stale period, usage, and zero tokens.
    const staleStart = Date.now() - 6 * 86_400_000;
    const staleEnd = staleStart + 7 * 86_400_000;
    await api.usageCycleSave({
      id: "cyc-agy-week-live",
      subscriptionId: "sub-agy-ultra",
      providerLabel: "Antigravity",
      accountLabel: "personal",
      cycleLabel: "周",
      periodStartMs: staleStart,
      periodEndMs: staleEnd,
      usedPercent: 12,
      tokensTotal: 0,
      tokensEffective: null,
      status: "active",
      endedAtMs: null,
      note: null,
      createdAt: 0,
      updatedAt: 0,
    });

    try {
      renderView();
      await waitForLedger();

      // 1. Per-row one-click sync fetches Gemini (40%), aligns period to geminiReset, and fills tokens.
      const agyWeekRow = rowWithDonut(currentRows(), 12);
      fireEvent.click(
        within(agyWeekRow).getByRole("button", {
          name: /^一键同步全部信息/,
        }),
      );

      await waitFor(() => {
        const updated = useUsageAnalyticsStore
          .getState()
          .cycles.find((c) => c.id === "cyc-agy-week-live");
        expect(updated?.usedPercent).toBe(40);
        expect(updated?.periodEndMs).toBe(geminiReset);
        expect(updated?.periodStartMs).toBe(geminiReset - 168 * 3_600_000);
        expect(updated?.tokensTotal).toBe(425_070_803);
        expect(updated?.tokensEffective).toBe(25_523_169);
      });
      expect(estimateSpy).toHaveBeenCalledWith({
        subscriptionId: "sub-agy-ultra",
        fromMs: geminiReset - 168 * 3_600_000,
        toMs: geminiReset,
        includeExternalLogs: true,
      });

      // 2. Opening the edit dialog shows labeled chips for both Gemini and Claude/GPT (Gemini first)
      //    plus a one-click auto-fetch all button.
      const syncedRow = rowWithDonut(currentRows(), 40);
      fireEvent.click(
        within(syncedRow).getByRole("button", { name: /^编辑额度周期/ }),
      );
      const dialog = await screen.findByRole("dialog");
      expect(
        within(dialog).getByRole("button", { name: "带入 Gemini Models 40%" }),
      ).toBeTruthy();
      expect(
        within(dialog).getByRole("button", {
          name: "带入 Claude and GPT models 85.6%",
        }),
      ).toBeTruthy();

      // Clear fields manually, then click one-click auto-fetch all inside the dialog.
      fireEvent.change(within(dialog).getByLabelText("使用率 %"), {
        target: { value: "" },
      });
      fireEvent.change(within(dialog).getByLabelText("总 Tokens"), {
        target: { value: "" },
      });
      fireEvent.click(
        within(dialog).getByRole("button", { name: "一键自动获取全部信息" }),
      );
      await waitFor(() => {
        expect(
          within(dialog).getByLabelText<HTMLInputElement>("使用率 %").value,
        ).toBe("40");
        expect(
          within(dialog).getByLabelText<HTMLInputElement>("总 Tokens").value,
        ).toBe("425070803");
        expect(
          within(dialog).getByLabelText<HTMLInputElement>(
            "额度成本 Tokens（可选）",
          ).value,
        ).toBe("25523169");
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      // 3. Section-level one-click sync refreshes all linked current cycles at once.
      estimateSpy.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "一键同步当前周期" }));
      await waitFor(() => {
        expect(estimateSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
      });
    } finally {
      await api.usageCycleDelete("cyc-agy-week-live").catch(() => undefined);
    }
  });

  test("auto-archives rolled-over cycle instead of overwriting it, and surfaces gap backfill with auto-filled observed quota", async () => {
    const now = Date.now();
    const oldStart = now - 8 * 86_400_000;
    const oldEnd = oldStart + 7 * 86_400_000; // expired 1 day ago
    const nextEnd = now + 6 * 86_400_000; // new weekly window

    vi.spyOn(api, "providerUsage").mockImplementation(async (id) =>
      id === "codex"
        ? {
            fetchedAt: now,
            items: [
              {
                label: "7 天窗口",
                usedPercent: 1,
                resetsAt: nextEnd,
                detail: null,
              },
            ],
          }
        : null,
    );
    vi.spyOn(api, "usageCycleEstimateTokens").mockImplementation(async (q) =>
      q.fromMs === oldStart
        ? {
            inputTokens: 80_000_000,
            cachedTokens: 78_000_000,
            outputTokens: 600_000,
            reasoningTokens: 0,
            totalTokens: 80_600_000,
            turnCount: 42,
            taskCount: 5,
            activeDays: 4,
            totalDurationMs: 60_000,
          }
        : {
            inputTokens: 1_000_000,
            cachedTokens: 800_000,
            outputTokens: 50_000,
            reasoningTokens: 0,
            totalTokens: 1_050_000,
            turnCount: 3,
            taskCount: 1,
            activeDays: 1,
            totalDurationMs: 5_000,
          },
    );
    vi.spyOn(api, "usageCycleObservedQuota").mockResolvedValue({
      usedPercent: 86.5,
      observedAtMs: oldEnd - 3_600_000,
      resetsAtMs: oldEnd,
      label: "7 天窗口",
      source: "codex-log",
    });

    const sub = await api.usageSubscriptionSave({
      id: "sub-rollover-test",
      name: "Rollover Codex Weekly",
      billingCycle: "weekly",
      customCycleDays: null,
      customCycleHours: null,
      cycleAnchorDay: 1,
      feeAmount: 0,
      currency: "USD",
      providers: ["codex"],
      modelPatterns: [],
      includeRemote: true,
      enabled: true,
      accountLabel: "rollover-acct",
      cycleShortLabel: "周",
    });
    const oldCycle = await api.usageCycleSave({
      id: "cyc-rollover-old",
      subscriptionId: sub.id,
      providerLabel: "Codex",
      accountLabel: "rollover-acct",
      cycleLabel: "周",
      periodStartMs: oldStart,
      periodEndMs: oldEnd,
      usedPercent: 52,
      tokensTotal: 40_000_000,
      tokensEffective: 2_000_000,
      status: "active",
      endedAtMs: null,
      note: null,
      createdAt: 0,
      updatedAt: 0,
    });

    // Also seed a separate subscription with a historical gap between history and active cycles.
    const gapSub = await api.usageSubscriptionSave({
      id: "sub-gap-test",
      name: "Gap Codex Weekly",
      billingCycle: "weekly",
      customCycleDays: null,
      customCycleHours: null,
      cycleAnchorDay: 1,
      feeAmount: 0,
      currency: "USD",
      providers: ["codex"],
      modelPatterns: [],
      includeRemote: true,
      enabled: true,
      accountLabel: "gap-acct",
      cycleShortLabel: "周",
    });
    const gapHist = await api.usageCycleSave({
      id: "cyc-gap-hist",
      subscriptionId: gapSub.id,
      providerLabel: "Codex",
      accountLabel: "gap-acct",
      cycleLabel: "周",
      periodStartMs: now - 14 * 86_400_000,
      periodEndMs: now - 7 * 86_400_000,
      usedPercent: 75,
      tokensTotal: 90_000_000,
      tokensEffective: 3_000_000,
      status: "earlyReset",
      endedAtMs: now - 5 * 86_400_000,
      note: null,
      createdAt: 0,
      updatedAt: 0,
    });
    const gapActive = await api.usageCycleSave({
      id: "cyc-gap-active",
      subscriptionId: gapSub.id,
      providerLabel: "Codex",
      accountLabel: "gap-acct",
      cycleLabel: "周",
      periodStartMs: now - 86_400_000,
      periodEndMs: now + 6 * 86_400_000,
      usedPercent: 2,
      tokensTotal: 0,
      tokensEffective: 0,
      status: "active",
      endedAtMs: null,
      note: null,
      createdAt: 0,
      updatedAt: 0,
    });

    try {
      renderView();
      await waitForLedger();

      // 1. Expired active cycle shows pure-local reminder badge and rolls over safely on sync.
      const rolloverRow = currentRows().find((row) =>
        within(row).queryByText("rollover-acct"),
      );
      expect(rolloverRow).toBeTruthy();
      expect(
        within(rolloverRow as HTMLElement).getByText("已到期 · 点同步自动归档"),
      ).toBeTruthy();

      fireEvent.click(
        within(rolloverRow as HTMLElement).getByRole("button", {
          name: /^一键同步全部信息/,
        }),
      );

      await waitFor(() => {
        const cycles = useUsageAnalyticsStore.getState().cycles;
        const archived = cycles.find((c) => c.id === oldCycle.id);
        const created = cycles.find(
          (c) =>
            c.subscriptionId === sub.id &&
            c.status === "active" &&
            c.id !== oldCycle.id,
        );
        expect(archived?.status).toBe("naturalRefresh");
        expect(archived?.usedPercent).toBe(86.5);
        expect(archived?.tokensTotal).toBe(80_600_000);
        expect(created?.usedPercent).toBe(1);
        expect(created?.periodEndMs).toBe(nextEnd);
      });

      // 2. Gap banner appears above history table and one-click backfill auto-fills tokens & observed quota.
      const gapBanner = await screen.findByRole("region", {
        name: /未记录的周期空档/,
      });
      expect(within(gapBanner).getByText(/gap-acct/)).toBeTruthy();
      fireEvent.click(
        within(gapBanner).getByRole("button", { name: "一键补录" }),
      );

      const backfillDialog = await screen.findByRole("dialog");
      await waitFor(() => {
        expect(
          within(backfillDialog).getByLabelText<HTMLInputElement>("使用率 %")
            .value,
        ).toBe("86.5");
        expect(
          within(backfillDialog).getByLabelText<HTMLInputElement>("总 Tokens")
            .value,
        ).toBe("1050000");
      });
      expect(
        within(backfillDialog).getByText(/已从本地日志恢复使用率 86\.5%/),
      ).toBeTruthy();
      fireEvent.click(
        within(backfillDialog).getByRole("button", { name: "取消" }),
      );
    } finally {
      const all = await api.usageCycleList();
      for (const c of all) {
        if (
          c.subscriptionId === sub.id ||
          c.subscriptionId === gapSub.id ||
          c.id === oldCycle.id ||
          c.id === gapHist.id ||
          c.id === gapActive.id
        ) {
          await api.usageCycleDelete(c.id).catch(() => undefined);
        }
      }
      await api.usageSubscriptionDelete(sub.id).catch(() => undefined);
      await api.usageSubscriptionDelete(gapSub.id).catch(() => undefined);
    }
  });
});
