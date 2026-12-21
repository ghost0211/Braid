import type { AgentQualityReport } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { NewTaskView } from "../composer/NewTaskView";
import { clearProviderModelsCache } from "../composer/options";
import { QualityTelemetrySection } from "./QualityTelemetrySection";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

describe("QualityTelemetrySection & AgentRecommendationBanner (WP-120)", () => {
  beforeEach(async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    localStorage.clear();
    clearProviderModelsCache();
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
    await useWorkspacesStore.getState().load();
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearProviderModelsCache();
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
    localStorage.clear();
  });

  test("renders 7 quality metrics, sample counts, low-confidence badge, and switches window/category filters", async () => {
    const querySpy = vi.spyOn(api, "agentQualityReport");
    render(
      <TooltipProvider>
        <QualityTelemetrySection />
      </TooltipProvider>,
    );

    const table = await screen.findByRole("table", {
      name: "Agent 质量统计表",
    });
    expect(screen.getByText("Agent 质量统计")).toBeTruthy();

    // All 7 metric headers + Agent + Samples columns are present.
    for (const header of [
      "Agent",
      "样本量",
      "首响中位数",
      "中位轮次耗时",
      "失败率",
      "平均纠偏",
      "对比采纳率",
      "首次测试通过率",
      "压缩频率",
    ]) {
      expect(
        within(table).getByRole("columnheader", { name: header }),
      ).toBeTruthy();
    }

    // High-confidence rows (Codex, Antigravity) do not carry the low-sample badge;
    // Claude (< 3 tasks) is forced lowConfidence and shows the neutral "样本较少" badge.
    const codexRow = within(table).getByTestId("quality-row-codex");
    expect(codexRow.getAttribute("data-low-confidence")).toBeNull();
    expect(within(codexRow).getByText(/18 任务/)).toBeTruthy();

    const claudeRow = within(table).getByTestId("quality-row-claude");
    expect(claudeRow.getAttribute("data-low-confidence")).toBe("true");
    expect(within(claudeRow).getByText("样本较少")).toBeTruthy();

    // Recommendation summary card is rendered at the top of the panel.
    expect(screen.getByTestId("quality-recommendation-card")).toBeTruthy();

    // Switch time window to 7 days and then All Time (days = 0).
    const windowGroup = screen.getByRole("group", {
      name: "质量统计时间窗口",
    });
    fireEvent.click(
      within(windowGroup).getByRole("button", { name: "近 7 天" }),
    );
    await waitFor(() =>
      expect(querySpy).toHaveBeenLastCalledWith({
        workspaceId: null,
        days: 7,
        category: "all",
      }),
    );

    fireEvent.click(within(windowGroup).getByRole("button", { name: "全部" }));
    await waitFor(() =>
      expect(querySpy).toHaveBeenLastCalledWith({
        workspaceId: null,
        days: 0,
        category: "all",
      }),
    );

    // Switch task category to Rust and then Frontend.
    const categoryGroup = screen.getByRole("group", {
      name: "按任务类型筛选",
    });
    fireEvent.click(
      within(categoryGroup).getByRole("button", { name: /^Rust/ }),
    );
    await waitFor(() =>
      expect(querySpy).toHaveBeenLastCalledWith({
        workspaceId: null,
        days: 0,
        category: "rust",
      }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("quality-recommendation-card").textContent,
      ).toContain("Codex");
    });

    fireEvent.click(
      within(categoryGroup).getByRole("button", { name: /^前端/ }),
    );
    await waitFor(() =>
      expect(querySpy).toHaveBeenLastCalledWith({
        workspaceId: null,
        days: 0,
        category: "frontend",
      }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("quality-recommendation-card").textContent,
      ).toContain("Antigravity");
    });
  });

  test("honestly displays insufficient-sample notice when all providers have fewer than 3 tasks", async () => {
    const lowReport: AgentQualityReport = {
      generatedAt: Date.now(),
      windowDays: 30,
      workspaceId: null,
      category: "all",
      totalTasks: 2,
      metrics: [
        {
          provider: "codex",
          sampleTasks: 2,
          sampleTurns: 3,
          lowConfidence: true,
          medianFirstResponseMs: 1200,
          medianTurnDurationMs: 14_000,
          taskFailureRate: 0,
          avgCorrectionTurns: 0.5,
          compareAdoptionRate: null,
          compareSampleCount: 0,
          firstPassCheckRate: 1,
          checkSampleCount: 2,
          compactionRate: 0,
        },
      ],
      categoryBreakdown: [],
      recommendation: null,
    };
    vi.spyOn(api, "agentQualityReport").mockResolvedValue(lowReport);

    render(
      <TooltipProvider>
        <QualityTelemetrySection />
      </TooltipProvider>,
    );

    const card = await screen.findByTestId("quality-recommendation-card");
    expect(card.textContent).toContain("样本量均少于 3 次任务");
    const row = screen.getByTestId("quality-row-codex");
    expect(within(row).getByText("样本较少")).toBeTruthy();
  });

  test("NewTaskView shows high-confidence recommendation banner, supports one-click select, and supports dismiss", async () => {
    // ws-braid defaults to agy, while mock telemetry recommends codex (12 Rust tasks, 92% first-pass).
    useUiStore.getState().openNewTask("ws-braid");

    render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );

    const banner = await screen.findByTestId("agent-recommendation-banner");
    expect(banner.textContent).toContain("该项目最近 12 次 Rust 任务中");
    expect(banner.textContent).toContain("Codex");
    expect(banner.textContent).toContain("92%");

    // One-click "选用" switches provider to Codex and quietly hides the banner.
    const picker = screen.getByRole("button", { name: "选择 Provider 与模型" });
    fireEvent.click(within(banner).getByRole("button", { name: "选用" }));

    await waitFor(() => {
      expect(picker.textContent).toContain("Codex");
      expect(screen.queryByTestId("agent-recommendation-banner")).toBeNull();
    });
  });

  test("NewTaskView recommendation banner can be dismissed without switching provider", async () => {
    useUiStore.getState().openNewTask("ws-braid");

    render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );

    const banner = await screen.findByTestId("agent-recommendation-banner");
    const picker = screen.getByRole("button", { name: "选择 Provider 与模型" });
    await waitFor(() => expect(picker.textContent).toContain("Gemini"));

    fireEvent.click(
      within(banner).getByRole("button", { name: "关闭推荐提示" }),
    );
    expect(screen.queryByTestId("agent-recommendation-banner")).toBeNull();
    // Provider stays unchanged.
    expect(picker.textContent).toContain("Gemini");
  });

  test("NewTaskView stays silently hidden for scratch chat, low-confidence recommendations, unavailable providers, or already-selected providers", async () => {
    const querySpy = vi.spyOn(api, "agentQualityReport");

    // 1. Free chat (workspaceId = null) -> never queries or renders banner.
    useUiStore.getState().openNewTask(null);
    const { unmount } = render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );
    await screen.findByRole("textbox", { name: "描述任务" });
    expect(querySpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("agent-recommendation-banner")).toBeNull();
    unmount();

    // 2. Project where defaultProvider already matches recommendation (ws-erow-api -> codex) -> hidden.
    useUiStore.getState().openNewTask("ws-erow-api");
    const r2 = render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );
    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("agent-recommendation-banner")).toBeNull();
    r2.unmount();

    // 3. Project with lowConfidence recommendation (sampleTasks < 3) -> silently hidden.
    querySpy.mockResolvedValueOnce({
      generatedAt: Date.now(),
      windowDays: 30,
      workspaceId: "ws-braid",
      category: "all",
      totalTasks: 2,
      metrics: [],
      categoryBreakdown: [],
      recommendation: {
        provider: "codex",
        category: "rust",
        workspaceScoped: true,
        sampleTasks: 2,
        lowConfidence: true,
        headlineMetric: "firstPassCheckRate",
        headlineValue: "100%",
        reason: "low sample",
        quotaHealthy: true,
      },
    });
    useUiStore.getState().openNewTask("ws-braid");
    const r3 = render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );
    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("agent-recommendation-banner")).toBeNull();
    r3.unmount();

    // 4. Project recommending an unavailable provider (claude is notLoggedIn in seed) -> silently hidden.
    querySpy.mockResolvedValueOnce({
      generatedAt: Date.now(),
      windowDays: 30,
      workspaceId: "ws-braid",
      category: "all",
      totalTasks: 5,
      metrics: [],
      categoryBreakdown: [],
      recommendation: {
        provider: "claude",
        category: "rust",
        workspaceScoped: true,
        sampleTasks: 5,
        lowConfidence: false,
        headlineMetric: "firstPassCheckRate",
        headlineValue: "100%",
        reason: "claude unavailable",
        quotaHealthy: true,
      },
    });
    useUiStore.getState().openNewTask("ws-braid");
    const r4 = render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );
    await waitFor(() => expect(querySpy).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId("agent-recommendation-banner")).toBeNull();
    r4.unmount();
  });

  test("renders cleanly in English locale and strictly uses styles/tokens.css color variables", async () => {
    await useSettingsStore.getState().save({ locale: "en", theme: "light" });
    render(
      <TooltipProvider>
        <QualityTelemetrySection />
      </TooltipProvider>,
    );

    const table = await screen.findByRole("table", {
      name: "Agent quality metrics table",
    });
    expect(screen.getByText("Agent Quality Telemetry")).toBeTruthy();
    expect(within(table).getByText("Low sample")).toBeTruthy();

    // Static CSS token hygiene: zero hardcoded hex, rgb(), or rgba() colors.
    const css = await readLocalText("./quality-telemetry.css");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).not.toMatch(/\bhsla?\s*\(/i);
  });
});
