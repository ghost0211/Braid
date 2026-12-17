import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../../App";
import { api } from "../../lib/ipc";
import { useCompareStore } from "../../stores/compare";
import { useDraftsStore } from "../../stores/drafts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useProviderConfigsStore } from "../settings/provider-meta";

function stubDomApis() {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: 1440,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

beforeEach(async () => {
  stubDomApis();
  await useTasksStore.getState().load();
  await useCompareStore.getState().load();
});

afterEach(() => {
  vi.restoreAllMocks();
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    selectedComparisonId: null,
    compareDraftPrefill: null,
    selectedScheduleId: null,
    scheduleDialogOpen: false,
    scheduleDialogInitial: null,
    paletteOpen: false,
    sidebarCollapsed: false,
    sidebarMobileOpen: false,
  });
  useUiStore.getState().resetNavigationHistory();
  useProviderConfigsStore.getState().resetAll();
  useDraftsStore.setState({ drafts: {} });
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

test("renders seeded 2-column comparison, switches to diff view, and sends parallel follow-up", async () => {
  render(<App />);

  // Click the Compare button in AppIconRail.
  const compareNavBtn = screen.getByRole("button", { name: "对比" });
  fireEvent.click(compareNavBtn);

  // CompareSidebar and both candidate columns appear.
  const sidebar = await screen.findByRole("complementary", {
    name: "多 Agent 对比侧栏",
  });
  expect(
    await within(sidebar).findByText("为登录流程补充 OTP 双因素校验"),
  ).toBeTruthy();

  const colAgy = await screen.findByRole("region", {
    name: "候选方案 Antigravity (agy)",
  });
  const colCodex = await screen.findByRole("region", {
    name: "候选方案 Codex",
  });
  expect(colAgy).toBeTruthy();
  expect(colCodex).toBeTruthy();
  expect(within(colCodex).getByText("+31")).toBeTruthy();

  // Switch globally to diff view and verify distinct changed files load in both columns.
  const allDiffBtn = screen.getByRole("button", { name: "全部看改动" });
  fireEvent.click(allDiffBtn);

  expect(
    await within(colAgy).findByRole("option", { name: /src\/auth\/otp\.ts/ }),
  ).toBeTruthy();
  expect(
    await within(colCodex).findByRole("option", {
      name: /src\/auth\/login\.ts/,
    }),
  ).toBeTruthy();

  // Switch back to chat view.
  fireEvent.click(screen.getByRole("button", { name: "全部看对话" }));

  // Synced follow-up sends api.taskPrompt in parallel to both active candidates.
  const promptSpy = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn-sync");
  const followUpInput = screen.getByLabelText("同步追问");
  fireEvent.change(followUpInput, {
    target: { value: "请再补充过期时间边界用例" },
  });
  fireEvent.click(screen.getByRole("button", { name: "同步追问" }));

  await waitFor(() => {
    expect(promptSpy).toHaveBeenCalledTimes(2);
  });
  const calledIds = promptSpy.mock.calls.map(([id]) => id).sort();
  expect(calledIds).toEqual(["task-cmp-agy", "task-cmp-codex"]);
}, 20_000);

test("creates a 3-candidate comparison from CompareLauncher and lands in 3-column workspace", async () => {
  useUiStore.getState().openNewCompare();
  render(<App />);

  expect(
    await screen.findByRole("heading", { name: "新建多 Agent 对比" }),
  ).toBeTruthy();

  // Default 2 candidate rows, click "+ 添加候选" to make 3 candidates.
  await waitFor(() => {
    expect(screen.getByTestId("compare-candidate-0")).toBeTruthy();
    expect(screen.getByTestId("compare-candidate-1")).toBeTruthy();
  });
  fireEvent.click(screen.getByRole("button", { name: "添加候选" }));
  expect(await screen.findByTestId("compare-candidate-2")).toBeTruthy();

  const promptInput = screen.getByLabelText("输入对比提示词");
  fireEvent.change(promptInput, {
    target: { value: "对比三种限流器实现方案并输出基准测试" },
  });

  const submitBtn = screen.getByRole("button", { name: "开始并排对比" });
  fireEvent.click(submitBtn);

  // Immediately switches to the new comparison workspace with 3 columns.
  await waitFor(() => {
    const selectedId = useUiStore.getState().selectedComparisonId;
    expect(selectedId).toBeTruthy();
    const created = useCompareStore
      .getState()
      .comparisons.find((c) => c.id === selectedId);
    expect(created?.entries).toHaveLength(3);
  });

  const columns = await screen.findAllByRole("region", { name: /^候选方案/ });
  expect(columns).toHaveLength(3);
}, 20_000);

test("AdoptWinnerDialog preserves Active state on merge conflict and adopts cleanly on retry", async () => {
  // Create a fresh comparison so test state is isolated from seeded demo mutations.
  const fresh = await useCompareStore.getState().create({
    workspaceId: "ws-braid",
    title: "采纳与冲突保护验证",
    approvalPolicy: "ask",
    useWorktree: true,
    baseBranch: "main",
    initialPrompt: [{ text: { text: "测试采纳流程" } }],
    candidates: [
      { provider: "agy", model: "gemini-4-neon", label: "方案甲" },
      { provider: "codex", model: "gpt-5.3-codex", label: "方案乙" },
    ],
  });

  // Ensure both tasks are idle before rendering adopt flow.
  await waitFor(
    async () => {
      await useTasksStore.getState().load();
      const tasks = useTasksStore.getState().tasks;
      const t0 = tasks.find((t) => t.id === fresh.entries[0].taskId);
      const t1 = tasks.find((t) => t.id === fresh.entries[1].taskId);
      expect(t0?.status).toBe("idle");
      expect(t1?.status).toBe("idle");
    },
    { timeout: 10_000 },
  );

  useUiStore.getState().openCompare(fresh.id);
  render(<App />);

  const colA = await screen.findByRole("region", { name: "候选方案 方案甲" });
  fireEvent.click(within(colA).getByRole("button", { name: "采纳此方案" }));

  const dialog = await screen.findByRole("dialog", { name: "采纳此方案" });
  expect(within(dialog).getByText("合并后清理胜出者 worktree")).toBeTruthy();

  // First attempt: simulate a merge conflict error.
  const adoptSpy = vi.spyOn(api, "compareAdopt").mockRejectedValueOnce({
    code: "conflict",
    message:
      "合并存在冲突（目标分支 main，来源分支 braid/a），已安全停止且未修改源工作区。冲突文件：\n- src/auth/login.ts",
  });

  fireEvent.click(
    within(dialog).getByRole("button", { name: "确认合并并采纳" }),
  );

  expect(
    await within(dialog).findByText(
      "合并冲突，已中止采纳（所有候选分支均已保留）",
    ),
  ).toBeTruthy();
  expect(within(dialog).getByText("src/auth/login.ts")).toBeTruthy();

  // Comparison status must still be active and loser must NOT be archived.
  expect(
    useCompareStore.getState().comparisons.find((c) => c.id === fresh.id)
      ?.status,
  ).toBe("active");
  expect(
    useTasksStore.getState().tasks.find((t) => t.id === fresh.entries[1].taskId)
      ?.archived,
  ).toBe(false);

  // Restore real mock implementation and retry adopt -> succeeds!
  adoptSpy.mockRestore();
  fireEvent.click(
    within(dialog).getByRole("button", { name: "确认合并并采纳" }),
  );

  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "采纳此方案" })).toBeNull();
  });

  expect(await within(colA).findByText("已采纳")).toBeTruthy();
  expect(
    useCompareStore.getState().comparisons.find((c) => c.id === fresh.id)
      ?.status,
  ).toBe("adopted");
  expect(
    useTasksStore.getState().tasks.find((t) => t.id === fresh.entries[1].taskId)
      ?.archived,
  ).toBe(true);
}, 20_000);

test("NewTaskView '多 Agent 对比' button navigates to CompareLauncher carrying workspace and draft text", async () => {
  useUiStore.getState().openNewTask("ws-braid");
  render(<App />);

  const newTaskInput = await screen.findByLabelText("描述任务");
  act(() => {
    fireEvent.change(newTaskInput, {
      target: { value: "请把鉴权中间件改造成无状态 JWT" },
    });
  });

  const compareShortcut = screen.getByRole("button", { name: "多 Agent 对比" });
  fireEvent.click(compareShortcut);

  expect(
    await screen.findByRole("heading", { name: "新建多 Agent 对比" }),
  ).toBeTruthy();

  const launcherInput = (await screen.findByLabelText(
    "输入对比提示词",
  )) as HTMLTextAreaElement;
  await waitFor(() => {
    expect(launcherInput.value).toBe("请把鉴权中间件改造成无状态 JWT");
  });
}, 20_000);

test("CompareColumn supports keyboard navigation for tabs and diff file listbox with aria-controls", async () => {
  vi.spyOn(api, "diffTask").mockResolvedValue([
    {
      path: "src/auth/otp.ts",
      change: "added",
      additions: 24,
      deletions: 0,
      binary: false,
    },
    {
      path: "src/auth/login.ts",
      change: "modified",
      additions: 12,
      deletions: 4,
      binary: false,
    },
    {
      path: "src/auth/session.ts",
      change: "modified",
      additions: 6,
      deletions: 2,
      binary: false,
    },
  ]);
  vi.spyOn(api, "diffFile").mockImplementation(async (_taskId, path) => ({
    path,
    oldText: "old",
    newText: "new",
    unified: "@@ -1 +1 @@\n-old\n+new",
    binary: false,
  }));

  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "对比" }));

  const colAgy = await screen.findByRole("region", {
    name: "候选方案 Antigravity (agy)",
  });
  const chatTab = within(colAgy).getByRole("tab", { name: "对话" });
  const diffTab = within(colAgy).getByRole("tab", { name: /^改动/ });
  const tabpanel = within(colAgy).getByRole("tabpanel");

  expect(chatTab.getAttribute("aria-controls")).toBe(tabpanel.id);
  expect(diffTab.getAttribute("aria-controls")).toBe(tabpanel.id);
  expect(chatTab.getAttribute("aria-selected")).toBe("true");
  expect(tabpanel.getAttribute("aria-labelledby")).toBe(chatTab.id);

  // ArrowRight switches from chat tab to diff tab and moves focus.
  chatTab.focus();
  fireEvent.keyDown(chatTab, { key: "ArrowRight" });
  expect(diffTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(diffTab);
  expect(tabpanel.getAttribute("aria-labelledby")).toBe(diffTab.id);

  // Verify listbox keyboard navigation (ArrowDown / End / Home / ArrowUp).
  const options = await within(colAgy).findAllByRole("option");
  expect(options).toHaveLength(3);
  expect(options[0].getAttribute("aria-selected")).toBe("true");
  expect(
    within(colAgy).getByRole("listbox").getAttribute("aria-controls"),
  ).toBeTruthy();

  options[0].focus();
  fireEvent.keyDown(options[0], { key: "ArrowDown" });
  expect(options[1].getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(options[1]);

  fireEvent.keyDown(options[1], { key: "End" });
  expect(options[2].getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(options[2]);

  fireEvent.keyDown(options[2], { key: "Home" });
  expect(options[0].getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(options[0]);

  fireEvent.keyDown(options[0], { key: "ArrowUp" });
  expect(options[2].getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(options[2]);

  // Home on diff tab returns to chat tab.
  diffTab.focus();
  fireEvent.keyDown(diffTab, { key: "Home" });
  expect(chatTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(chatTab);
}, 20_000);
