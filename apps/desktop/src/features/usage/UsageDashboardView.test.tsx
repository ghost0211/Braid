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
import {
  buildReimbursementMarkdown,
  buildUsageCsv,
  UsageDashboardView,
} from "./UsageDashboardView";
import { resetManualUsageRefreshState } from "./useProviderUsageRefresh";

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
    loading: false,
    saving: false,
    error: null,
  });
}

describe("UsageDashboardView & Subscription Reimbursement Workflow", () => {
  beforeEach(async () => {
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

  test("renders KPIs, daily SVG chart, model/workspace tables, source footnote, and re-queries on range & toggle changes", async () => {
    const querySpy = vi.spyOn(api, "usageAnalytics");

    render(
      <TooltipProvider>
        <UsageDashboardView />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Wait for initial load
    await waitFor(() => {
      expect(screen.getByText("总 Token 消耗")).toBeTruthy();
      expect(
        screen.getByRole("img", { name: "每日各 Agent Token 消耗堆叠柱状图" }),
      ).toBeTruthy();
    });

    expect(screen.getByText("缓存命中率")).toBeTruthy();
    expect(screen.getByText("完成轮次与活跃天数")).toBeTruthy();
    expect(screen.getByText("启用订阅周期费用")).toBeTruthy();
    expect(screen.getByText("模型分布明细")).toBeTruthy();
    expect(screen.getByText("项目使用分布")).toBeTruthy();
    expect(screen.getByText("数据来源与去重说明")).toBeTruthy();
    expect(screen.getByText(/Braid 本地库/)).toBeTruthy();
    expect(screen.getByText(/本机 Codex 日志/)).toBeTruthy();
    expect(screen.getByText("Google AI Ultra (Antigravity)")).toBeTruthy();

    // Switch to Last Month triggers re-query with earlier bounds
    const lastMonthBtn = screen.getByRole("button", { name: "上月" });
    fireEvent.click(lastMonthBtn);
    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledTimes(2);
    });
    const firstQuery = querySpy.mock.calls[0]?.[0];
    const lastMonthQuery = querySpy.mock.calls[1]?.[0];
    expect((lastMonthQuery?.fromMs ?? 0) < (firstQuery?.fromMs ?? 0)).toBe(
      true,
    );

    // Toggle "含本机外部日志" off -> triggers re-query with includeExternalLogs=false
    const extSwitch = screen.getByRole("switch", { name: "含本机外部日志" });
    fireEvent.click(extSwitch);
    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledTimes(3);
    });
    expect(querySpy.mock.calls[2]?.[0].includeExternalLogs).toBe(false);
    await waitFor(() => {
      expect(screen.queryByText(/本机 Codex 日志/)).toBeNull();
    });

    // Toggle "合并 SSH 同类 Agent" off -> triggers re-query with mergeRemoteProviders=false
    const mergeSwitch = screen.getByRole("switch", {
      name: "合并 SSH 同类 Agent",
    });
    fireEvent.click(mergeSwitch);
    await waitFor(() => {
      expect(querySpy).toHaveBeenCalledTimes(4);
    });
    expect(querySpy.mock.calls[3]?.[0].mergeRemoteProviders).toBe(false);
    await waitFor(() => {
      expect(screen.getAllByText(/ubuntu-dev/).length).toBeGreaterThan(0);
    });
  });

  test("supports full subscription CRUD: preset fill, save, edit manual supplement, and delete", async () => {
    render(
      <TooltipProvider>
        <UsageDashboardView />
        <ToastViewport />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("订阅计费周期")).toBeTruthy();
    });

    // 1. Open Add Subscription dialog and apply Codex preset
    fireEvent.click(screen.getByRole("button", { name: "添加订阅" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("添加订阅方案")).toBeTruthy();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Codex / ChatGPT" }),
    );
    const nameInput =
      within(dialog).getByLabelText<HTMLInputElement>("订阅名称");
    expect(nameInput.value).toBe("ChatGPT Pro / Codex");

    // Customize name & quota and save
    fireEvent.change(nameInput, {
      target: { value: "Team Codex Reimbursement" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(screen.getByText("Team Codex Reimbursement")).toBeTruthy();
    });

    // 2. Edit the newly created subscription to add manual supplement usage + note
    fireEvent.click(
      screen.getByRole("button", {
        name: "编辑订阅 Team Codex Reimbursement",
      }),
    );
    const editDialog = await screen.findByRole("dialog");
    fireEvent.change(
      within(editDialog).getByLabelText("手动追加 Token（百万 M）"),
      { target: { value: "4.5" } },
    );
    fireEvent.change(within(editDialog).getByLabelText("补充说明 / 报销备注"), {
      target: { value: "Web 端方案评审补充" },
    });
    fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(screen.getByText("Web 端方案评审补充")).toBeTruthy();
      expect(screen.getByText(/\+4\.5M 手动补充/)).toBeTruthy();
    });

    // 3. Delete the subscription and verify removal
    fireEvent.click(
      screen.getByRole("button", {
        name: "删除订阅 Team Codex Reimbursement",
      }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Team Codex Reimbursement")).toBeNull();
    });
  });

  test("reimbursement snapshot mode hides edit/delete controls, shows voucher note, and exports Markdown & CSV", async () => {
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

    render(
      <TooltipProvider>
        <UsageDashboardView />
        <ToastViewport />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Google AI Ultra (Antigravity)")).toBeTruthy();
    });

    // Enter a local reimbursement voucher note
    const noteInput = screen.getByLabelText("报销说明（仅本地保存）");
    fireEvent.change(noteInput, {
      target: { value: "2026年12月研发订阅报销单" },
    });

    // Sync live official quota -> renders inline inside matching subscription card
    fireEvent.click(screen.getByRole("button", { name: "同步实时额度" }));
    await waitFor(() => {
      expect(screen.getAllByText("官方实时配额").length).toBeGreaterThan(0);
    });

    // Copy Markdown summary
    fireEvent.click(screen.getByRole("button", { name: "复制报销摘要" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const md = writeText.mock.calls[0]?.[0] as string;
    expect(md).toContain("AI 编程工具订阅与用量报销摘要");
    expect(md).toContain("2026年12月研发订阅报销单");
    expect(md).toContain("Google AI Ultra (Antigravity)");
    expect(md).toContain("模型用量明细");

    // Export CSV
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:mock-csv");

    // Verify pure helpers produce structured CSV & English Markdown
    const currentReport = useUsageAnalyticsStore.getState().report;
    expect(currentReport).not.toBeNull();
    if (currentReport) {
      const csv = buildUsageCsv(currentReport);
      expect(csv.startsWith("\uFEFFsection,name,")).toBe(true);
      expect(csv).toContain("subscription,");
      expect(csv).toContain("daily,");
      expect(csv).toContain("model,");
      expect(csv).toContain("workspace,");

      const enMd = buildReimbursementMarkdown(
        currentReport,
        "Engineering Q4 reimbursement",
        "en",
      );
      expect(enMd).toContain("Reimbursement Summary");
      expect(enMd).toContain("Engineering Q4 reimbursement");
    }

    // Enter Reimbursement Snapshot Mode -> hides Edit/Delete/Add buttons, shows static note & Exit button
    expect(
      screen.getByRole("button", {
        name: "编辑订阅 Google AI Ultra (Antigravity)",
      }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "报销截图模式" }));

    expect(
      screen.queryByRole("button", {
        name: "编辑订阅 Google AI Ultra (Antigravity)",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "删除订阅 Google AI Ultra (Antigravity)",
      }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "添加订阅" })).toBeNull();
    expect(screen.getByText("2026年12月研发订阅报销单")).toBeTruthy();
    expect(screen.getByText("AI 编程工具订阅与用量报销凭证")).toBeTruthy();

    // Exit Snapshot Mode restores controls
    fireEvent.click(screen.getByRole("button", { name: "退出截图模式" }));
    expect(screen.getByRole("button", { name: "添加订阅" })).toBeTruthy();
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
});
