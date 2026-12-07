import type { ProviderUsage, TaskEvent } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api, type BraidApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import {
  defaultProviderConfig,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import {
  ContextWindowRing,
  computeCacheHitRate,
  contextOccupancyLevel,
  formatTokens,
} from "./ContextWindowRing";
import { AccountQuotaRing } from "./ProviderUsageIndicator";
import {
  refreshAllProviderUsage,
  resetManualUsageRefreshState,
  useProviderUsageRefresh,
} from "./useProviderUsageRefresh";

function AccountQuotaHarness() {
  useProviderUsageRefresh();
  return <AccountQuotaRing />;
}

function captureTaskEvents() {
  let listener: Parameters<BraidApi["onTaskEvent"]>[0] | undefined;
  let seq = 0;
  const unsubscribe = vi.fn();
  vi.spyOn(api, "onTaskEvent").mockImplementation((callback) => {
    listener = callback;
    return unsubscribe;
  });
  return {
    emit(taskId: string, event: TaskEvent) {
      act(() =>
        listener?.({
          taskId,
          event,
          seq: ++seq,
          ts: Date.now(),
          turnId: "turn",
        }),
      );
    },
    unsubscribe,
  };
}

function quotaSnapshot(percent: number, credits = "0 credits"): ProviderUsage {
  return {
    fetchedAt: Date.now(),
    items: [
      {
        label: "Codex · 5 小时",
        usedPercent: 22,
        resetsAt: null,
        detail: "You have used some of your 5-hour limit.",
      },
      {
        label: "Codex · 每周",
        usedPercent: percent,
        resetsAt: Date.now() + 61 * 60_000,
        detail: "You have used some of your weekly limit.",
      },
      { label: "备用额度", usedPercent: null, resetsAt: null, detail: null },
      { label: "Credits", usedPercent: null, resetsAt: null, detail: credits },
    ],
  };
}

function seedTranscriptContext(
  taskId: string,
  opts: {
    usedTokens: number;
    contextWindow: number;
    instructionsTokens?: number | null;
    input?: number;
    cached?: number | null;
    output?: number;
    reasoning?: number | null;
  },
) {
  const base = createTranscriptState(taskId);
  const input = opts.input ?? 0;
  const output = opts.output ?? 0;
  const cached = opts.cached ?? null;
  const reasoning = opts.reasoning ?? null;
  const lastUsage =
    input > 0 || output > 0 ? { input, output, cached, reasoning } : null;
  useTranscriptStore.setState((store) => ({
    tasks: {
      ...store.tasks,
      [taskId]: {
        ...base,
        ready: true,
        contextWindow: {
          usedTokens: opts.usedTokens,
          contextWindow: opts.contextWindow,
          instructionsTokens: opts.instructionsTokens ?? null,
          lastUsage,
        },
        tokenTotals: {
          totalInput: input,
          totalCached: cached ?? 0,
          totalOutput: output,
          totalReasoning: reasoning ?? 0,
        },
      },
    },
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2028-01-01T00:00:00Z"));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  resetManualUsageRefreshState();
  useProvidersStore.setState({ providers: [], usage: {} });
  useTasksStore.setState({ tasks: [] });
  useTranscriptStore.setState({ tasks: {} });
});

afterEach(() => {
  cleanup();
  resetManualUsageRefreshState();
  useProvidersStore.setState({ providers: [], usage: {} });
  useTasksStore.setState({ tasks: [] });
  useTranscriptStore.setState({ tasks: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("ContextWindowRing opens only on click (never hover), closes on Escape, switches color tiers, and displays cache hit rate", () => {
  // Helper sanity checks
  expect(contextOccupancyLevel(null)).toBe("empty");
  expect(contextOccupancyLevel(59.9)).toBe("normal");
  expect(contextOccupancyLevel(60)).toBe("warning");
  expect(contextOccupancyLevel(79.9)).toBe("warning");
  expect(contextOccupancyLevel(80)).toBe("danger");
  expect(computeCacheHitRate(13619, 9600)).toBeCloseTo(70.489, 2);
  expect(computeCacheHitRate(0, 0)).toBeNull();
  expect(formatTokens(417700)).toBe("417.7K");
  expect(formatTokens(512000)).toBe("512K");

  // 1. Empty state (e.g. New Chat): hover does not open, click shows guidance, Esc closes.
  const { rerender } = render(
    <TooltipProvider>
      <ContextWindowRing taskId={null} />
    </TooltipProvider>,
  );
  const emptyBtn = screen.getByRole("button", {
    name: "上下文窗口 · 暂无数据",
  });
  expect(emptyBtn.dataset.contextLevel).toBe("empty");
  fireEvent.mouseEnter(emptyBtn);
  fireEvent.focus(emptyBtn);
  expect(screen.queryByText("开始对话后将显示本会话上下文占用")).toBeNull();

  fireEvent.click(emptyBtn);
  expect(screen.getByText("开始对话后将显示本会话上下文占用")).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? emptyBtn, { key: "Escape" });
  expect(screen.queryByText("开始对话后将显示本会话上下文占用")).toBeNull();

  // 2. Normal tier (< 60%) with Codex-like cache hit rate (70.5%)
  seedTranscriptContext("ctx-task", {
    usedTokens: 13736,
    contextWindow: 475000,
    input: 13619,
    cached: 9600,
    output: 117,
    reasoning: 42,
  });
  rerender(
    <TooltipProvider>
      <ContextWindowRing taskId="ctx-task" />
    </TooltipProvider>,
  );
  const normalBtn = screen.getByRole("button", {
    name: "上下文窗口 · 已用 3%",
  });
  expect(normalBtn.dataset.contextLevel).toBe("normal");
  fireEvent.click(normalBtn);
  expect(screen.getByText("3% 已用")).toBeTruthy();
  expect(screen.getByText("13.7K / 475K tokens")).toBeTruthy();
  expect(screen.getByText("70.5% · 9.6K / 13.6K")).toBeTruthy();
  expect(screen.getByText("输入 13.6K · 输出 117 · 思考 42")).toBeTruthy();

  // 3. Warning tier (60% - 80%)
  act(() => {
    seedTranscriptContext("ctx-task", {
      usedTokens: 348160,
      contextWindow: 512000,
      input: 0,
      output: 0,
    });
  });
  expect(
    screen.getByRole("button", { name: "上下文窗口 · 已用 68%" }).dataset
      .contextLevel,
  ).toBe("warning");
  expect(screen.getByText("68% 已用")).toBeTruthy();
  expect(screen.getByText("—")).toBeTruthy();

  // 4. Danger tier (>= 80%) with instructions breakdown
  act(() => {
    seedTranscriptContext("ctx-task", {
      usedTokens: 419840,
      contextWindow: 512000,
      instructionsTokens: 21800,
      input: 41482,
      cached: 23364,
      output: 412,
      reasoning: 115,
    });
  });
  const dangerBtn = screen.getByRole("button", {
    name: "上下文窗口 · 已用 82%",
  });
  expect(dangerBtn.dataset.contextLevel).toBe("danger");
  expect(screen.getByText("82% 已用")).toBeTruthy();
  expect(screen.getByText("指令与工具")).toBeTruthy();
  expect(screen.getByText("对话内容")).toBeTruthy();
  expect(screen.getByText("剩余可用")).toBeTruthy();
  expect(screen.getByText("56.3% · 23.4K / 41.5K")).toBeTruthy();
});

test("AccountQuotaRing never polls in background; auto-refreshes on popover open with short debounce, keeps manual refresh, and handles passive updates", async () => {
  const { emit, unsubscribe } = captureTaskEvents();
  const loadSpy = vi.spyOn(api, "providerUsage");
  const tasks = await api.taskList();
  const codexTask = tasks.find((item) => item.provider === "codex");
  if (!codexTask) throw new Error("Expected a mock Codex task");
  useTasksStore.setState({ tasks: [codexTask] });
  await act(() => useProvidersStore.getState().load());

  const { unmount } = render(
    <TooltipProvider>
      <AccountQuotaHarness />
    </TooltipProvider>,
  );

  // Advance 10 minutes and fire multiple turnCompleted events -> ZERO automatic providerUsage calls!
  const completed: TaskEvent = {
    type: "turnCompleted",
    turnId: "turn",
    stopReason: "endTurn",
    usage: null,
    durationMs: 1000,
  };
  emit("background-task-1", completed);
  emit("background-task-2", completed);
  await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(loadSpy).not.toHaveBeenCalled();

  const quotaBtn = screen.getByRole("button", { name: "账号额度" });
  expect(quotaBtn.hasAttribute("data-quota-level")).toBe(false);

  // Hover/focus does NOT open popover or query providers
  fireEvent.mouseEnter(quotaBtn);
  fireEvent.focus(quotaBtn);
  expect(screen.queryByRole("button", { name: "刷新账号额度" })).toBeNull();
  expect(loadSpy).not.toHaveBeenCalled();

  // Click opens popover and immediately auto-triggers api.providerUsage for ready usage-capable providers
  await act(async () => {
    fireEvent.click(quotaBtn);
  });
  expect(loadSpy.mock.calls.map(([id]) => id)).toEqual([
    "agy",
    "codex",
    "mock",
  ]);

  // Concise agy labels rendered, verbose English detail hidden, Codex null quota shows friendly message
  expect(screen.getByText("Gemini · 每周")).toBeTruthy();
  expect(screen.getByText("Claude / GPT · 每周")).toBeTruthy();
  expect(
    screen.queryByText(/You have used some of your weekly limit/),
  ).toBeNull();
  expect(screen.getByText("当前配置未上报官方额度")).toBeTruthy();
  expect(quotaBtn.dataset.quotaLevel).toBeUndefined();
  expect(
    screen.getByRole<HTMLProgressElement>("progressbar", {
      name: "Claude / GPT · 每周已用额度",
    }).dataset.quotaLevel,
  ).toBe("approval");

  // Rapid close & reopen within the short debounce window does NOT hammer providerUsage
  fireEvent.click(quotaBtn);
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  await act(async () => {
    fireEvent.click(quotaBtn);
  });
  expect(loadSpy).toHaveBeenCalledTimes(3);

  // Manual refresh button inside the open popover still triggers immediately
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刷新账号额度" }));
  });
  expect(loadSpy).toHaveBeenCalledTimes(6);

  // Closing and staying closed for 10 minutes performs ZERO background polling
  fireEvent.click(quotaBtn);
  await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(loadSpy).toHaveBeenCalledTimes(6);

  // Reopening after the debounce window triggers a fresh auto-refresh
  await act(async () => {
    fireEvent.click(quotaBtn);
  });
  expect(loadSpy).toHaveBeenCalledTimes(9);

  // Passive usageUpdated event from Codex updates live without invoking providerUsage
  emit(codexTask.id, { type: "usageUpdated", usage: quotaSnapshot(96.3) });
  expect(loadSpy).toHaveBeenCalledTimes(9);
  expect(quotaBtn.dataset.quotaLevel).toBeUndefined();
  expect(screen.getByText("Codex · 每周")).toBeTruthy();
  expect(screen.getByText("已用 96.3%")).toBeTruthy();
  const high = screen.getByRole("progressbar", {
    name: "Codex · 每周已用额度",
  });
  expect(high.getAttribute("value")).toBe("96.3");
  expect(high.dataset.quotaLevel).toBe("error");
  expect(screen.getByText("0 credits")).toBeTruthy();
  emit(codexTask.id, {
    type: "usageUpdated",
    usage: quotaSnapshot(96.3, "无限制"),
  });
  expect(screen.getByText("无限制")).toBeTruthy();
  expect(
    screen.queryByRole("progressbar", { name: "备用额度已用额度" }),
  ).toBeNull();
  expect(screen.getByText("1 小时 1 分钟后重置")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getByText("1 小时后重置")).toBeTruthy();

  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

test("disabled providers are hidden from the quota popover and auto-refresh on open", async () => {
  const loadSpy = vi.spyOn(api, "providerUsage");
  await useProvidersStore.getState().load();
  const providers = useProvidersStore.getState().providers;
  const previousConfigs = useProviderConfigsStore.getState().configs;
  useProviderConfigsStore.setState({
    configs: {
      ...previousConfigs,
      codex: { ...defaultProviderConfig, enabled: false },
    },
  });
  try {
    render(
      <TooltipProvider>
        <AccountQuotaRing />
      </TooltipProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "账号额度" }));
    });
    const refresh = screen.getByRole<HTMLButtonElement>("button", {
      name: "刷新账号额度",
    });
    expect(loadSpy.mock.calls.map(([id]) => id)).toEqual(["agy", "mock"]);
    expect(screen.queryByText("Codex")).toBeNull();

    act(() =>
      useProviderConfigsStore.setState({
        configs: Object.fromEntries(
          providers.map(({ id }) => [
            id,
            { ...defaultProviderConfig, enabled: false },
          ]),
        ),
      }),
    );
    expect(screen.getByText("所有 Provider 均已停用")).toBeTruthy();
    expect(refresh.disabled).toBe(true);
  } finally {
    cleanup();
    useProviderConfigsStore.setState({ configs: previousConfigs });
  }
});

test("resolves a task outside the store and preserves newer passive usageUpdated during manual refresh", async () => {
  const { emit } = captureTaskEvents();
  const providers = await api.providerList();
  const tasks = await api.taskList();
  const codex = tasks.find((item) => item.provider === "codex");
  if (!codex) throw new Error("Expected a mock Codex task");
  useProvidersStore.setState({
    providers: providers.filter(({ id }) => id === "codex"),
  });
  const lookup = vi.spyOn(api, "taskGet");
  let resolveReply!: (usage: ProviderUsage | null) => void;
  const reply = new Promise<ProviderUsage | null>((resolve) => {
    resolveReply = resolve;
  });
  vi.spyOn(api, "providerUsage").mockReturnValue(reply);
  renderHook(() => useProviderUsageRefresh());

  // Start manual refresh
  let refreshDone!: Promise<void>;
  act(() => {
    refreshDone = refreshAllProviderUsage();
  });

  // Newer passive event arrives while manual refresh IPC is still in flight
  const latest = quotaSnapshot(95);
  emit(codex.id, { type: "usageUpdated", usage: latest });
  await act(async () => {});
  expect(lookup).toHaveBeenCalledWith(codex.id);
  expect(useProvidersStore.getState().usage.codex).toEqual(latest);

  // Stale/null manual IPC response finishes -> newer passive snapshot is preserved
  await act(async () => {
    resolveReply(null);
    await refreshDone;
  });
  expect(useProvidersStore.getState().usage.codex).toEqual(latest);

  // Stale passive event is ignored
  const stale = { ...quotaSnapshot(1), fetchedAt: latest.fetchedAt - 1 };
  emit(codex.id, { type: "usageUpdated", usage: stale });
  await act(async () => {});
  expect(useProvidersStore.getState().usage.codex).toEqual(latest);
});
