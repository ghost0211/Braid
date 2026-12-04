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
import { ProviderUsageRing } from "./ProviderUsageIndicator";
import { useProviderUsageRefresh } from "./useProviderUsageRefresh";

function UsageRingHarness() {
  useProviderUsageRefresh();
  return <ProviderUsageRing activeProviderId="codex" />;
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

function quotaSnapshot(percent: number): ProviderUsage {
  return {
    fetchedAt: Date.now(),
    items: [
      { label: "5 小时窗口", usedPercent: 22, resetsAt: null, detail: null },
      {
        label: "每周额度",
        usedPercent: percent,
        resetsAt: Date.now() + 61 * 60_000,
        detail: "Plus 订阅",
      },
      { label: "备用额度", usedPercent: null, resetsAt: null, detail: null },
    ],
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2028-01-01T00:00:00Z"));
  useProvidersStore.setState({ providers: [], usage: {} });
  useTasksStore.setState({ tasks: [] });
});

afterEach(() => {
  cleanup();
  useProvidersStore.setState({ providers: [], usage: {} });
  useTasksStore.setState({ tasks: [] });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("shows mock Codex quotas, live thresholds and the reset countdown in the composer quota ring", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const { emit } = captureTaskEvents();
  const tasks = await api.taskList();
  const task = tasks.find((item) => item.provider === "codex");
  if (!task) throw new Error("Expected a mock Codex task");
  useTasksStore.setState({ tasks: [task] });
  render(
    <TooltipProvider>
      <UsageRingHarness />
    </TooltipProvider>,
  );
  await act(() => useProvidersStore.getState().load());

  const indicator = screen.getByRole("button", { name: "Codex · 就绪" });
  fireEvent.focus(indicator);
  expect(screen.getAllByText("就绪 · 0.42.0").length).toBeGreaterThan(0);
  expect(screen.getAllByText("已用 22%").length).toBeGreaterThan(0);

  emit(task.id, { type: "usageUpdated", usage: quotaSnapshot(79.9) });
  expect(indicator.hasAttribute("data-quota-level")).toBe(false);
  emit(task.id, { type: "usageUpdated", usage: quotaSnapshot(80) });
  expect(indicator.dataset.quotaLevel).toBe("approval");
  emit(task.id, { type: "usageUpdated", usage: quotaSnapshot(95) });
  expect(indicator.dataset.quotaLevel).toBe("error");
  expect(screen.getAllByText("已用 95%").length).toBeGreaterThan(0);
  expect(
    screen
      .getAllByRole("progressbar", { name: "每周额度已用额度" })[0]
      ?.getAttribute("value"),
  ).toBe("95");
  expect(
    screen.queryByRole("progressbar", { name: "备用额度已用额度" }),
  ).toBeNull();
  expect(screen.getAllByText("1 小时 1 分钟后重置").length).toBeGreaterThan(0);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getAllByText("1 小时后重置").length).toBeGreaterThan(0);
});

test("refreshes supported providers at startup, every five minutes and after a burst of turns", async () => {
  const { emit, unsubscribe } = captureTaskEvents();
  const load = vi.spyOn(api, "providerUsage");
  await useProvidersStore.getState().load();
  const view = renderHook(() => useProviderUsageRefresh());
  await act(async () => {});
  expect(load.mock.calls.map(([id]) => id)).toEqual(["agy", "codex", "mock"]);

  const completed: TaskEvent = {
    type: "turnCompleted",
    turnId: "turn",
    stopReason: "endTurn",
    usage: null,
    durationMs: 1000,
  };
  emit("background-task-1", completed);
  emit("background-task-2", completed);
  await act(() => vi.advanceTimersByTimeAsync(29_999));
  expect(load).toHaveBeenCalledTimes(3);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(load).toHaveBeenCalledTimes(6);
  await act(() => vi.advanceTimersByTimeAsync(270_000));
  expect(load).toHaveBeenCalledTimes(9);

  emit("background-task-3", completed);
  view.unmount();
  await act(() => vi.advanceTimersByTimeAsync(300_000));
  expect(load).toHaveBeenCalledTimes(9);
  expect(unsubscribe).toHaveBeenCalledOnce();
});

test("resolves a task outside the store and preserves its newer event during IPC refresh", async () => {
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

  const latest = quotaSnapshot(95);
  emit(codex.id, { type: "usageUpdated", usage: latest });
  await act(async () => {});
  expect(lookup).toHaveBeenCalledWith(codex.id);
  expect(useProvidersStore.getState().usage.codex).toEqual(latest);

  await act(async () => resolveReply(null));
  const stale = { ...quotaSnapshot(1), fetchedAt: latest.fetchedAt - 1 };
  emit(codex.id, { type: "usageUpdated", usage: stale });
  await act(async () => {});
  expect(useProvidersStore.getState().usage.codex).toEqual(latest);
});
