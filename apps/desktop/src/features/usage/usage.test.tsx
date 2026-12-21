import type {
  ProviderInfo,
  ProviderUsage,
  Task,
  TaskEvent,
} from "@braid/protocol-ts";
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
import { useSshHostsStore } from "../../stores/ssh-hosts";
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
  normalizeContextWindow,
} from "./ContextWindowRing";
import {
  AccountQuotaRing,
  availableQuotaLevel,
  computeAvailablePercent,
} from "./ProviderUsageIndicator";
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

test("context ring shows the threshold and a compact hint", () => {
  seedTranscriptContext("threshold", {
    usedTokens: 7500,
    contextWindow: 10000,
  });
  render(
    <TooltipProvider>
      <ContextWindowRing taskId="threshold" />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: "上下文窗口 · 已用 75%" });
  expect(button.textContent).toContain("75%");
  fireEvent.click(button);
  expect(screen.getByText(/compact/)).toBeTruthy();
});

test("shows OpenCode token usage when the context limit is unknown", () => {
  seedTranscriptContext("opencode-live", {
    usedTokens: 12_400,
    contextWindow: 0,
    input: 12_400,
    output: 230,
    reasoning: 96,
    cached: 6200,
  });
  render(
    <TooltipProvider>
      <ContextWindowRing taskId="opencode-live" />
    </TooltipProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "上下文窗口 · Token 统计" }),
  );
  expect(screen.getByText("窗口上限未知")).toBeTruthy();
  expect(screen.getByText("当前占用 12.4K tokens")).toBeTruthy();
  expect(screen.getByText(/50\.0% · 6\.2K \/ 12\.4K/)).toBeTruthy();
  expect(screen.getByText(/输出 230 · 思考 96/)).toBeTruthy();
});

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
  useSshHostsStore.setState({ hosts: [] });
  useTasksStore.setState({ tasks: [] });
  useTranscriptStore.setState({ tasks: {} });
});

afterEach(() => {
  cleanup();
  resetManualUsageRefreshState();
  useProvidersStore.setState({ providers: [], usage: {} });
  useSshHostsStore.setState({ hosts: [] });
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
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.getByText("Gemini · 每周")).toBeTruthy();
  expect(screen.getByText("Claude / GPT · 每周")).toBeTruthy();
  expect(
    screen.queryByText(/You have used some of your weekly limit/),
  ).toBeNull();
  expect(screen.getByText("当前配置未上报官方额度")).toBeTruthy();
  expect(quotaBtn.dataset.quotaLevel).toBeUndefined();
  expect(
    screen.getByRole<HTMLProgressElement>("progressbar", {
      name: "Claude / GPT · 每周可用额度",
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
  expect(screen.getByText("可用 3.7%")).toBeTruthy();
  const lowAvail = screen.getByRole("progressbar", {
    name: "Codex · 每周可用额度",
  });
  expect(lowAvail.getAttribute("value")).toBe("3.7");
  expect(lowAvail.dataset.quotaLevel).toBe("error");
  expect(screen.getByText("0 credits")).toBeTruthy();
  emit(codexTask.id, {
    type: "usageUpdated",
    usage: quotaSnapshot(96.3, "无限制"),
  });
  expect(screen.getByText("无限制")).toBeTruthy();
  expect(
    screen.queryByRole("progressbar", { name: "备用额度可用额度" }),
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

test("ContextWindowRing caps historical agy and remote agy 1M windows to 512K without altering codex", () => {
  expect(normalizeContextWindow(1_048_576, "agy")).toBe(512_000);
  expect(normalizeContextWindow(1_048_576, "ssh:dev:agy")).toBe(512_000);
  expect(normalizeContextWindow(256_000, "agy")).toBe(256_000);
  expect(normalizeContextWindow(1_000_000, "codex")).toBe(1_000_000);
  expect(normalizeContextWindow(1_000_000, "ssh:dev:codex")).toBe(1_000_000);

  const makeTask = (id: string, provider: string): Task => ({
    id,
    workspaceId: "ws-1",
    title: id,
    provider,
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "running",
    unread: false,
    cwd: "/repo",
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastEventSeq: 1,
  });

  useTasksStore.setState({
    tasks: [
      makeTask("legacy-agy", "agy"),
      makeTask("legacy-ssh-agy", "ssh:ubuntu-dev:agy"),
      makeTask("codex-1m", "codex"),
    ],
  });

  seedTranscriptContext("legacy-agy", {
    usedTokens: 419_840,
    contextWindow: 1_048_576,
  });
  seedTranscriptContext("legacy-ssh-agy", {
    usedTokens: 317_440,
    contextWindow: 1_048_576,
  });
  seedTranscriptContext("codex-1m", {
    usedTokens: 400_000,
    contextWindow: 1_000_000,
  });

  const { rerender } = render(
    <TooltipProvider>
      <ContextWindowRing taskId="legacy-agy" />
    </TooltipProvider>,
  );
  const agyBtn = screen.getByRole("button", { name: "上下文窗口 · 已用 82%" });
  expect(agyBtn.dataset.contextLevel).toBe("danger");
  fireEvent.click(agyBtn);
  expect(screen.getByText("82% 已用")).toBeTruthy();
  expect(screen.getByText("419.8K / 512K tokens")).toBeTruthy();

  rerender(
    <TooltipProvider>
      <ContextWindowRing taskId="legacy-ssh-agy" />
    </TooltipProvider>,
  );
  const remoteAgyBtn = screen.getByRole("button", {
    name: "上下文窗口 · 已用 62%",
  });
  expect(remoteAgyBtn.dataset.contextLevel).toBe("warning");
  expect(screen.getByText("317.4K / 512K tokens")).toBeTruthy();

  rerender(
    <TooltipProvider>
      <ContextWindowRing taskId="codex-1m" />
    </TooltipProvider>,
  );
  const codexBtn = screen.getByRole("button", {
    name: "上下文窗口 · 已用 40%",
  });
  expect(codexBtn.dataset.contextLevel).toBe("normal");
  expect(screen.getByText("400K / 1M tokens")).toBeTruthy();
});

test("AccountQuotaRing splits local and SSH host tabs, refreshes only active tab on demand, and renders available quota percentages", async () => {
  expect(computeAvailablePercent(12)).toBe(88);
  expect(computeAvailablePercent(96.3)).toBe(3.7);
  expect(availableQuotaLevel(5)).toBe("error");
  expect(availableQuotaLevel(20)).toBe("approval");
  expect(availableQuotaLevel(20.1)).toBeUndefined();

  const makeProvider = (
    id: string,
    displayName: string,
    version = "1.0.0",
  ): ProviderInfo => ({
    id,
    displayName,
    status: "ready",
    version,
    executable: null,
    capabilities: {
      loadSession: true,
      setModel: true,
      setMode: true,
      images: false,
      slashCommands: true,
      plan: true,
      usage: true,
    },
    statusDetail: null,
  });

  useSshHostsStore.setState({
    hosts: [
      {
        id: "host-1",
        name: "ubuntu-dev",
        host: "10.0.0.10",
        port: 22,
        user: "dev",
        identityFile: null,
        extraSshArgs: [],
        defaultRemoteRoot: null,
        agyCommand: null,
        codexCommand: null,
        enabled: true,
      },
      {
        id: "host-2",
        name: "gpu-box",
        host: "10.0.0.20",
        port: 22,
        user: "ml",
        identityFile: null,
        extraSshArgs: [],
        defaultRemoteRoot: null,
        agyCommand: null,
        codexCommand: null,
        enabled: true,
      },
    ],
  });

  useProvidersStore.setState({
    providers: [
      makeProvider("agy", "Antigravity", "2.1.0"),
      makeProvider("codex", "Codex", "0.42.0"),
      makeProvider("ssh:host-1:agy", "Antigravity · ubuntu-dev", "2.1.0"),
      makeProvider("ssh:host-1:codex", "Codex · ubuntu-dev", "0.42.0"),
      makeProvider("ssh:host-2:agy", "Antigravity · gpu-box", "2.1.0"),
    ],
    usage: {},
  });

  const usageSpy = vi
    .spyOn(api, "providerUsage")
    .mockImplementation(async (providerId) => {
      if (providerId === "agy") {
        return {
          fetchedAt: Date.now(),
          items: [
            {
              label: "Gemini · 每周",
              usedPercent: 12,
              resetsAt: null,
              detail: null,
            },
          ],
        };
      }
      if (providerId === "ssh:host-1:agy") {
        return {
          fetchedAt: Date.now(),
          items: [
            {
              label: "Gemini · 每周 · 超长模型配额名称验证不撑出横向滚动条",
              usedPercent: 85,
              resetsAt: null,
              detail: null,
            },
          ],
        };
      }
      if (providerId === "ssh:host-1:codex") {
        return {
          fetchedAt: Date.now(),
          items: [
            {
              label: "Codex · 每周",
              usedPercent: 96.3,
              resetsAt: null,
              detail: null,
            },
            {
              label: "Credits",
              usedPercent: null,
              resetsAt: null,
              detail: "0 credits",
            },
          ],
        };
      }
      return null;
    });

  render(
    <TooltipProvider>
      <AccountQuotaHarness />
    </TooltipProvider>,
  );

  // Zero background polling before opening
  await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(usageSpy).not.toHaveBeenCalled();

  // Opening defaults to 本机 tab and queries ONLY local providers
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "账号额度" }));
  });
  expect(usageSpy.mock.calls.map(([id]) => id)).toEqual(["agy", "codex"]);

  const tablist = screen.getByRole("tablist", { name: "主机环境" });
  expect(tablist.textContent).toContain("本机");
  expect(tablist.textContent).toContain("ubuntu-dev");
  expect(tablist.textContent).toContain("gpu-box");
  expect(
    screen.getByRole("tab", { name: "本机" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByText(/已用 12%/)).toBeTruthy();
  expect(screen.getByText("可用 88%")).toBeTruthy();
  const localBar = screen.getByRole<HTMLProgressElement>("progressbar", {
    name: "Gemini · 每周可用额度",
  });
  expect(localBar.getAttribute("value")).toBe("88");
  expect(localBar.dataset.quotaLevel).toBeUndefined();

  // Clicking ubuntu-dev tab refreshes ONLY host-1 providers
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: "ubuntu-dev" }));
  });
  expect(usageSpy.mock.calls.map(([id]) => id)).toEqual([
    "agy",
    "codex",
    "ssh:host-1:agy",
    "ssh:host-1:codex",
  ]);
  expect(screen.getByText("可用 15%")).toBeTruthy();
  expect(screen.getByText("可用 3.7%")).toBeTruthy();
  expect(screen.getByText("0 credits")).toBeTruthy();
  expect(
    screen.getByRole<HTMLProgressElement>("progressbar", {
      name: "Gemini · 每周 · 超长模型配额名称验证不撑出横向滚动条可用额度",
    }).dataset.quotaLevel,
  ).toBe("approval");
  expect(
    screen.getByRole<HTMLProgressElement>("progressbar", {
      name: "Codex · 每周可用额度",
    }).dataset.quotaLevel,
  ).toBe("error");
  // Card title inside remote tab strips redundant host suffix
  expect(screen.getByText("Antigravity")).toBeTruthy();
  expect(screen.getByText("Codex")).toBeTruthy();
  expect(screen.queryByText("Antigravity · ubuntu-dev")).toBeNull();

  // Switching back and forth within 4s debounce does not re-query either tab
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: "本机" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name: "ubuntu-dev" }));
  });
  expect(usageSpy).toHaveBeenCalledTimes(4);

  // Manual refresh button refreshes ONLY the currently active remote tab
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "刷新账号额度" }));
  });
  expect(usageSpy.mock.calls.slice(4).map(([id]) => id)).toEqual([
    "ssh:host-1:agy",
    "ssh:host-1:codex",
  ]);
});

test("passive Codex usageUpdated silently updates matching active quota cycle with zero providerUsage calls", async () => {
  const { emit } = captureTaskEvents();
  const usageSpy = vi.spyOn(api, "providerUsage");
  const now = Date.now();
  const startMs = now - 2 * 86_400_000;
  const endMs = startMs + 7 * 86_400_000;

  const sub = await api.usageSubscriptionSave({
    id: "sub-passive-codex",
    name: "Passive Codex Weekly",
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
    accountLabel: "passive-acct",
    cycleShortLabel: "周",
  });
  const cycle = await api.usageCycleSave({
    id: "cyc-passive-codex",
    subscriptionId: sub.id,
    providerLabel: "Codex",
    accountLabel: "passive-acct",
    cycleLabel: "周",
    periodStartMs: startMs,
    periodEndMs: endMs,
    usedPercent: 30,
    tokensTotal: 12_000_000,
    tokensEffective: 500_000,
    status: "active",
    endedAtMs: null,
    note: null,
    createdAt: 0,
    updatedAt: 0,
  });

  const tasks = await api.taskList();
  const codexTask = tasks.find((item) => item.provider === "codex");
  if (!codexTask) throw new Error("Expected a mock Codex task");
  useTasksStore.setState({ tasks: [codexTask] });
  await act(() => useProvidersStore.getState().load());

  const { unmount } = renderHook(() => useProviderUsageRefresh());
  try {
    emit(codexTask.id, {
      type: "usageUpdated",
      usage: {
        fetchedAt: now + 5_000,
        items: [
          {
            label: "Codex · 每周",
            usedPercent: 64.5,
            resetsAt: endMs,
            detail: null,
          },
        ],
      },
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
    });

    const updated = (await api.usageCycleList()).find((c) => c.id === cycle.id);
    expect(updated?.usedPercent).toBe(64.5);
    expect(updated?.status).toBe("active");
    expect(usageSpy).not.toHaveBeenCalled();
  } finally {
    unmount();
    await api.usageCycleDelete(cycle.id).catch(() => undefined);
    await api.usageSubscriptionDelete(sub.id).catch(() => undefined);
  }
});
