import type {
  CompareCandidateMetrics,
  CompareVerificationReport,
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
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "../../App";
import { api } from "../../lib/ipc";
import { useCompareStore } from "../../stores/compare";
import { useDraftsStore } from "../../stores/drafts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useProviderConfigsStore } from "../settings/provider-meta";
import {
  COMPARE_ARENA_PREFS_STORAGE_KEY,
  loadCompareArenaPrefs,
  saveCompareArenaPrefs,
} from "./compare-layout";
import {
  COMPARE_NOTES_STORAGE_KEY,
  loadCompareNotes,
  saveCompareNote,
} from "./compare-notes";
import { sortCompareCandidates } from "./compare-verify-utils";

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

  const colAgy = await screen.findByRole(
    "region",
    { name: "候选方案 Antigravity (agy)" },
    { timeout: 5_000 },
  );
  const colCodex = await screen.findByRole(
    "region",
    { name: "候选方案 Codex" },
    { timeout: 5_000 },
  );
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

test("sortCompareCandidates orders candidates accurately across all 4 dimensions", () => {
  const candidates: CompareCandidateMetrics[] = [
    {
      taskId: "t-a",
      provider: "agy",
      model: "gemini-4-neon",
      label: "Agy",
      position: 0,
      taskStatus: "idle",
      durationMs: 3200,
      filesChanged: 4,
      additions: 90,
      deletions: 30,
      totalTokens: 15_000,
      checkStatus: "failed",
      checkExitCode: 1,
      checkDurationMs: 1200,
      checkCommand: "pnpm check",
      checkSummary: "2/4 tests passed",
      checkLogTail: "FAIL",
      testsPassed: 2,
      testsTotal: 4,
      lintWarnings: 3,
      skipReason: null,
    },
    {
      taskId: "t-b",
      provider: "codex",
      model: "gpt-5.3-codex",
      label: "Codex",
      position: 1,
      taskStatus: "idle",
      durationMs: 14_000,
      filesChanged: 1,
      additions: 12,
      deletions: 4,
      totalTokens: 32_000,
      checkStatus: "passed",
      checkExitCode: 0,
      checkDurationMs: 900,
      checkCommand: "pnpm check",
      checkSummary: "5/5 tests passed",
      checkLogTail: "PASS",
      testsPassed: 5,
      testsTotal: 5,
      lintWarnings: 0,
      skipReason: null,
    },
    {
      taskId: "t-c",
      provider: "claude",
      model: "claude-sonnet-4",
      label: "Claude",
      position: 2,
      taskStatus: "idle",
      durationMs: 7500,
      filesChanged: 2,
      additions: 30,
      deletions: 10,
      totalTokens: 8200,
      checkStatus: "passed",
      checkExitCode: 0,
      checkDurationMs: 1000,
      checkCommand: "pnpm check",
      checkSummary: "5/5 tests passed · 1 warning",
      checkLogTail: "PASS",
      testsPassed: 5,
      testsTotal: 5,
      lintWarnings: 1,
      skipReason: null,
    },
  ];

  expect(
    sortCompareCandidates(candidates, "checkFirst").map((c) => c.taskId),
  ).toEqual(["t-b", "t-c", "t-a"]);
  expect(
    sortCompareCandidates(candidates, "leastChanges").map((c) => c.taskId),
  ).toEqual(["t-b", "t-c", "t-a"]);
  expect(
    sortCompareCandidates(candidates, "fastest").map((c) => c.taskId),
  ).toEqual(["t-a", "t-c", "t-b"]);
  expect(
    sortCompareCandidates(candidates, "fewestTokens").map((c) => c.taskId),
  ).toEqual(["t-c", "t-a", "t-b"]);
});

test("runs unified verification, renders metrics & expandable failure log, and sorts across all 4 modes", async () => {
  const initialReport: CompareVerificationReport = {
    comparisonId: "cmp-demo-otp",
    workspaceId: "ws-braid",
    checkCommand: "pnpm check",
    generatedAt: Date.now(),
    candidates: [
      {
        taskId: "task-cmp-agy",
        provider: "agy",
        model: "gemini-4-neon",
        label: "Antigravity (agy)",
        position: 0,
        taskStatus: "idle",
        durationMs: 3200,
        filesChanged: 3,
        additions: 80,
        deletions: 20,
        totalTokens: 9000,
        checkStatus: "notRun",
        checkCommand: "pnpm check",
      },
      {
        taskId: "task-cmp-codex",
        provider: "codex",
        model: "gpt-5.3-codex",
        label: "Codex",
        position: 1,
        taskStatus: "idle",
        durationMs: 12_400,
        filesChanged: 1,
        additions: 12,
        deletions: 3,
        totalTokens: 28_000,
        checkStatus: "notRun",
        checkCommand: "pnpm check",
      },
    ],
  };

  const verifiedReport: CompareVerificationReport = {
    ...initialReport,
    candidates: [
      {
        ...initialReport.candidates[0],
        checkStatus: "failed",
        checkExitCode: 1,
        checkDurationMs: 1420,
        checkSummary: "3/4 tests passed · 1 warning",
        checkLogTail:
          "FAIL tests/otp-verify.spec.ts\n  × rejects expired OTP code after 30s window",
        testsPassed: 3,
        testsTotal: 4,
        lintWarnings: 1,
      },
      {
        ...initialReport.candidates[1],
        checkStatus: "passed",
        checkExitCode: 0,
        checkDurationMs: 920,
        checkSummary: "5/5 tests passed",
        checkLogTail: "PASS tests/otp-verify.spec.ts (5 passed)",
        testsPassed: 5,
        testsTotal: 5,
        lintWarnings: 0,
      },
    ],
  };

  vi.spyOn(api, "compareVerificationSummary").mockResolvedValue(initialReport);
  const runSpy = vi
    .spyOn(api, "compareRunVerification")
    .mockResolvedValue(verifiedReport);

  useUiStore.getState().openCompare("cmp-demo-otp");
  render(<App />);

  const matrix = await screen.findByRole("region", { name: "验收对比矩阵" });
  expect(await within(matrix).findByText("pnpm check")).toBeTruthy();

  // Trigger unified verification.
  fireEvent.click(within(matrix).getByRole("button", { name: "统一运行验收" }));
  await waitFor(() => {
    expect(runSpy).toHaveBeenCalledWith("cmp-demo-otp", null);
  });

  // Matrix reflects pass/fail statuses, test ratios, lint warnings, duration, and tokens.
  expect(await within(matrix).findByText("3/4 通过")).toBeTruthy();
  expect(within(matrix).getByText("5/5 通过")).toBeTruthy();
  expect(within(matrix).getByText("1 告警")).toBeTruthy();
  expect(within(matrix).getByText("0 告警")).toBeTruthy();
  expect(within(matrix).getByText("3.2s")).toBeTruthy();
  expect(within(matrix).getByText("12s")).toBeTruthy();
  expect(within(matrix).getByText("9.0k")).toBeTruthy();
  expect(within(matrix).getByText("28.0k")).toBeTruthy();

  const rowOrder = () =>
    Array.from(
      matrix.querySelectorAll<HTMLElement>("tr.compare-verify-row"),
    ).map((row) => row.dataset.taskId);

  // Default checkFirst -> Codex (passed) before Agy (failed).
  expect(rowOrder()).toEqual(["task-cmp-codex", "task-cmp-agy"]);

  // Least changes -> Codex (15 lines) before Agy (100 lines).
  fireEvent.click(within(matrix).getByRole("button", { name: "改动最少" }));
  expect(rowOrder()).toEqual(["task-cmp-codex", "task-cmp-agy"]);

  // Fastest -> Agy (3.2s) before Codex (12s).
  fireEvent.click(within(matrix).getByRole("button", { name: "耗时最短" }));
  expect(rowOrder()).toEqual(["task-cmp-agy", "task-cmp-codex"]);

  // Fewest tokens -> Agy (9.0k) before Codex (28.0k).
  fireEvent.click(within(matrix).getByRole("button", { name: "Token 最省" }));
  expect(rowOrder()).toEqual(["task-cmp-agy", "task-cmp-codex"]);

  // Back to checkFirst -> Codex first again.
  fireEvent.click(within(matrix).getByRole("button", { name: "验收优先" }));
  expect(rowOrder()).toEqual(["task-cmp-codex", "task-cmp-agy"]);

  // Expand failed log tail inline.
  fireEvent.click(
    within(matrix).getByRole("button", {
      name: "查看或收起 Antigravity (agy) 验收日志",
    }),
  );
  expect(
    await within(matrix).findByText(
      /rejects expired OTP code after 30s window/,
    ),
  ).toBeTruthy();

  // "仅重测失败项" targets ONLY failed candidate task IDs.
  fireEvent.click(within(matrix).getByRole("button", { name: "仅重测失败项" }));
  await waitFor(() => {
    expect(runSpy).toHaveBeenLastCalledWith("cmp-demo-otp", ["task-cmp-agy"]);
  });
}, 20_000);

test("blind review hides all candidate Provider/Model/Branch identities in matrix and columns until revealed or adopted", async () => {
  useUiStore.getState().openCompare("cmp-demo-otp");
  render(<App />);

  const matrix = await screen.findByRole("region", { name: "验收对比矩阵" });
  expect(await within(matrix).findByText("Antigravity (agy)")).toBeTruthy();
  expect(within(matrix).getByText("Codex")).toBeTruthy();
  expect(
    await screen.findByRole("region", { name: "候选方案 Antigravity (agy)" }),
  ).toBeTruthy();

  // Enable blind review mode.
  fireEvent.click(screen.getByRole("button", { name: "切换盲评模式" }));

  // Columns and matrix now display anonymous Option A / Option B.
  const blindColA = await screen.findByRole("region", {
    name: "候选方案 方案 A",
  });
  const blindColB = await screen.findByRole("region", {
    name: "候选方案 方案 B",
  });
  expect(within(matrix).getByText("方案 A")).toBeTruthy();
  expect(within(matrix).getByText("方案 B")).toBeTruthy();

  // Zero leakage of provider name, model name, or branch name in matrix and column headers.
  const colAHead = blindColA.querySelector("header") as HTMLElement;
  const colBHead = blindColB.querySelector("header") as HTMLElement;
  for (const area of [matrix, colAHead, colBHead]) {
    const text = area.textContent ?? "";
    expect(text).not.toMatch(
      /Antigravity|Codex|gemini-4-neon|gpt-5\.3-codex|cmp-otp-agy|cmp-otp-codex/i,
    );
    expect(area.querySelector(".ui-provider-dot")).toBeNull();
  }

  // Opening AdoptWinnerDialog reveals the real identity for explicit confirmation.
  fireEvent.click(
    within(blindColA).getByRole("button", { name: "采纳此方案" }),
  );
  const adoptDialog = await screen.findByRole("dialog", { name: "采纳此方案" });
  expect(within(adoptDialog).getByText("Antigravity (agy)")).toBeTruthy();
  fireEvent.click(within(adoptDialog).getByRole("button", { name: "取消" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "采纳此方案" })).toBeNull();
  });

  // Turning off blind mode restores full Provider/Model names everywhere.
  fireEvent.click(screen.getByRole("button", { name: "切换盲评模式" }));
  expect(
    await screen.findByRole("region", { name: "候选方案 Antigravity (agy)" }),
  ).toBeTruthy();
  expect(within(matrix).getByText("Antigravity (agy)")).toBeTruthy();
  expect(within(matrix).getByText("Codex")).toBeTruthy();
}, 20_000);

test("sends structured repair prompt only to failed candidates (never passed) and triggers independent review", async () => {
  useUiStore.getState().openCompare("cmp-demo-otp");
  render(<App />);

  const matrix = await screen.findByRole("region", { name: "验收对比矩阵" });
  // Run mock verification on cmp-demo-otp: task-cmp-agy fails, task-cmp-codex passes.
  fireEvent.click(
    await within(matrix).findByRole("button", { name: "统一运行验收" }),
  );
  expect(await within(matrix).findByText("3/4 通过")).toBeTruthy();
  expect(within(matrix).getByText("5/5 通过")).toBeTruthy();

  const promptSpy = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn-fix");

  // 1. Batch "要求失败候选修复" sends prompt ONLY to failed task-cmp-agy, skipping passed task-cmp-codex.
  fireEvent.click(
    within(matrix).getByRole("button", { name: "要求失败候选修复" }),
  );
  await waitFor(() => {
    expect(promptSpy).toHaveBeenCalledTimes(1);
  });
  expect(promptSpy.mock.calls[0]?.[0]).toBe("task-cmp-agy");
  const firstBlocks = promptSpy.mock.calls[0]?.[1] ?? [];
  const promptText =
    firstBlocks[0] && "text" in firstBlocks[0] ? firstBlocks[0].text.text : "";
  expect(promptText).toContain("pnpm check");
  expect(promptText).toContain("1");
  expect(promptText).toContain("rejects expired OTP code");

  // 2. Single-column failed repair button inside the failed column works identically.
  promptSpy.mockClear();
  const colAgy = screen.getByRole("region", {
    name: "候选方案 Antigravity (agy)",
  });
  fireEvent.click(
    within(colAgy).getByRole("button", {
      name: "要求 Antigravity (agy) 修复验收失败项",
    }),
  );
  await waitFor(() => {
    expect(promptSpy).toHaveBeenCalledTimes(1);
  });
  expect(promptSpy.mock.calls[0]?.[0]).toBe("task-cmp-agy");

  // 3. Independent review button opens dialog and calls api.taskStartIndependentReview.
  const reviewSpy = vi.spyOn(api, "taskStartIndependentReview");
  fireEvent.click(
    within(matrix).getByRole("button", {
      name: "对 Antigravity (agy) 发起独立审阅",
    }),
  );

  const reviewDialog = await screen.findByRole("dialog", {
    name: "发起独立代码审阅",
  });
  const focusInput = within(reviewDialog).getByLabelText("重点关注（可选）");
  fireEvent.change(focusInput, { target: { value: "重点核查 OTP 过期逻辑" } });
  fireEvent.click(
    within(reviewDialog).getByRole("button", { name: "发起审阅" }),
  );

  await waitFor(() => {
    expect(reviewSpy).toHaveBeenCalledTimes(1);
  });
  expect(reviewSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceTaskId: "task-cmp-agy",
      scope: "uncommitted",
      focusNote: "重点核查 OTP 过期逻辑",
    }),
  );

  // Success banner lets user jump directly to the created review task.
  const openReviewBtn = await within(matrix).findByRole("button", {
    name: "查看审阅",
  });
  fireEvent.click(openReviewBtn);
  const createdReview = await reviewSpy.mock.results[0]?.value;
  expect(useUiStore.getState().selectedTaskId).toBe(createdReview.id);
}, 20_000);

test("displays configuration hint while preserving metrics when scripts.check is not configured", async () => {
  vi.spyOn(api, "compareVerificationSummary").mockResolvedValue({
    comparisonId: "cmp-demo-otp",
    workspaceId: "ws-braid",
    checkCommand: null,
    generatedAt: Date.now(),
    candidates: [
      {
        taskId: "task-cmp-agy",
        provider: "agy",
        model: "gemini-4-neon",
        label: "Antigravity (agy)",
        position: 0,
        taskStatus: "idle",
        durationMs: 7850,
        filesChanged: 3,
        additions: 64,
        deletions: 12,
        totalTokens: 24_798,
        checkStatus: "unsupported",
        skipReason: "项目根目录未配置 braid.json",
      },
      {
        taskId: "task-cmp-codex",
        provider: "codex",
        model: "gpt-5.3-codex",
        label: "Codex",
        position: 1,
        taskStatus: "idle",
        durationMs: 6100,
        filesChanged: 2,
        additions: 31,
        deletions: 5,
        totalTokens: 18_400,
        checkStatus: "unsupported",
        skipReason: "项目根目录未配置 braid.json",
      },
    ],
  });

  useUiStore.getState().openCompare("cmp-demo-otp");
  render(<App />);

  const matrix = await screen.findByRole("region", { name: "验收对比矩阵" });
  expect(
    await within(matrix).findByText(/未配置 braid\.json 的 scripts\.check/),
  ).toBeTruthy();
  const runBtn = within(matrix).getByRole("button", {
    name: "统一运行验收",
  }) as HTMLButtonElement;
  expect(runBtn.disabled).toBe(true);
  expect(within(matrix).getByText("7.9s")).toBeTruthy();
  expect(within(matrix).getByText("24.8k")).toBeTruthy();
  expect(within(matrix).getByText("+64")).toBeTruthy();
}, 20_000);

test("CompareLauncher batch-selects multiple models for one Agent and creates 7-candidate comparison", async () => {
  useUiStore.getState().openNewCompare();
  render(<App />);

  expect(
    await screen.findByRole("heading", { name: "新建多 Agent 对比" }),
  ).toBeTruthy();
  await waitFor(() => {
    expect(screen.getByTestId("compare-candidate-0")).toBeTruthy();
    expect(screen.getByTestId("compare-candidate-1")).toBeTruthy();
  });
  expect(screen.getByText("候选方案（2 / 8）")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "同 Agent 批量选模型" }));
  const batchDialog = await screen.findByRole("dialog", {
    name: "同 Agent 批量选模型",
  });

  // Search filters the loaded model catalog.
  const searchInput = within(batchDialog).getByLabelText("搜索模型");
  fireEvent.change(searchInput, { target: { value: "Hydrogen" } });
  await waitFor(() => {
    expect(within(batchDialog).getAllByRole("checkbox")).toHaveLength(1);
  });
  fireEvent.change(searchInput, { target: { value: "" } });
  await waitFor(() => {
    expect(within(batchDialog).getAllByRole("checkbox")).toHaveLength(5);
  });

  for (const checkbox of within(batchDialog).getAllByRole("checkbox")) {
    fireEvent.click(checkbox);
  }
  expect(within(batchDialog).getByText("已选 5 个模型")).toBeTruthy();
  fireEvent.click(
    within(batchDialog).getByRole("button", { name: "追加 5 个候选" }),
  );
  await waitFor(() => {
    expect(
      screen.queryByRole("dialog", { name: "同 Agent 批量选模型" }),
    ).toBeNull();
  });
  expect(screen.getByText("候选方案（7 / 8）")).toBeTruthy();
  expect(screen.getByTestId("compare-candidate-6")).toBeTruthy();

  fireEvent.change(screen.getByLabelText("输入对比提示词"), {
    target: { value: "同 Agent 多模型批量对比限流实现" },
  });
  fireEvent.click(screen.getByRole("button", { name: "开始并排对比" }));

  await waitFor(() => {
    const selectedId = useUiStore.getState().selectedComparisonId;
    expect(selectedId).toBeTruthy();
    const created = useCompareStore
      .getState()
      .comparisons.find((item) => item.id === selectedId);
    expect(created?.entries).toHaveLength(7);
    const labels = created?.entries.map((entry) => entry.label) ?? [];
    expect(labels).toEqual(
      expect.arrayContaining([
        "Gemini 4 Neon",
        "Gemini 4 Carbon",
        "Gemini 4 Hydrogen",
        "Orchestrator (Carbon)",
        "Claude Sonnet 5.5",
      ]),
    );
  });

  const columns = await screen.findAllByRole("region", {
    name: /^候选方案/,
  });
  expect(columns).toHaveLength(7);
}, 20_000);

test("arena supports layout modes, focus/Esc, hide/restore, pinned baseline, and proportional sync scroll", async () => {
  const fresh = await useCompareStore.getState().create({
    workspaceId: "ws-braid",
    title: "弹性分屏布局测试",
    approvalPolicy: "ask",
    useWorktree: false,
    baseBranch: null,
    initialPrompt: [{ text: { text: "测试弹性分屏与同步滚动" } }],
    candidates: [
      { provider: "agy", model: "gemini-4-neon", label: "候选一" },
      { provider: "codex", model: "gpt-5.3-codex", label: "候选二" },
      { provider: "mock", model: "mock-fast", label: "候选三" },
      { provider: "mock", model: "mock-pro", label: "候选四" },
    ],
  });
  useUiStore.getState().openCompare(fresh.id);
  render(<App />);

  await screen.findByRole("region", { name: "候选方案 候选一" });
  const grid = () =>
    document.querySelector<HTMLElement>(".compare-columns-grid") as HTMLElement;

  expect(grid().dataset.layout).toBe("scroll");
  expect(grid().dataset.visibleCols).toBe("3");
  expect(screen.getByRole("button", { name: "向左翻列" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "向右翻列" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "2 列" }));
  expect(grid().dataset.visibleCols).toBe("2");
  fireEvent.click(screen.getByRole("button", { name: "4 列" }));
  expect(grid().dataset.visibleCols).toBe("4");

  fireEvent.click(screen.getByRole("button", { name: "多行网格" }));
  expect(grid().dataset.layout).toBe("grid");
  expect(screen.getByRole("button", { name: "2×2" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "3×2" }));
  expect(grid().dataset.grid).toBe("3x2");
  fireEvent.click(screen.getByRole("button", { name: "2×2" }));
  expect(grid().dataset.grid).toBe("2x2");
  expect(loadCompareArenaPrefs(fresh.id)).toMatchObject({
    layoutMode: "grid",
    gridLayout: "2x2",
    visibleCols: 4,
  });
  expect(
    JSON.parse(localStorage.getItem(COMPARE_ARENA_PREFS_STORAGE_KEY) ?? "{}"),
  ).toHaveProperty(fresh.id);

  fireEvent.click(screen.getByRole("button", { name: "并排滚动" }));
  fireEvent.click(screen.getByRole("button", { name: "2 列" }));
  expect(grid().dataset.layout).toBe("scroll");

  // Hide and restore a candidate column without deleting its task.
  fireEvent.click(screen.getByRole("button", { name: "隐藏候选列 候选三" }));
  expect(screen.queryByRole("region", { name: "候选方案 候选三" })).toBeNull();
  const hiddenChip = document.querySelector<HTMLElement>(
    `.compare-arena-chip[data-task-id="${fresh.entries[2].taskId}"]`,
  );
  expect(hiddenChip?.dataset.hidden).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "恢复候选列 候选三" }));
  expect(
    await screen.findByRole("region", { name: "候选方案 候选三" }),
  ).toBeTruthy();

  // Pin candidate two as baseline and confirm it moves to the leftmost slot.
  fireEvent.click(screen.getByRole("button", { name: "固定基准列 候选二" }));
  expect(grid().dataset.pinnedTaskId).toBe(fresh.entries[1].taskId);
  const orderedColumns = Array.from(
    grid().querySelectorAll<HTMLElement>(".compare-column"),
  ).map((node) => node.dataset.taskId);
  expect(orderedColumns[0]).toBe(fresh.entries[1].taskId);
  expect(screen.getByText("基准")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "取消固定基准列 候选二" }),
  );
  expect(grid().dataset.pinnedTaskId).toBeUndefined();

  // Focus one column to full width, exit via button, then re-enter and exit via Esc.
  fireEvent.click(screen.getByRole("button", { name: "展开聚焦 候选一" }));
  expect(grid().dataset.layout).toBe("focus");
  expect(grid().dataset.focusedTaskId).toBe(fresh.entries[0].taskId);
  expect(screen.getAllByRole("region", { name: /^候选方案/ })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "退出聚焦 候选一" }));
  expect(grid().dataset.layout).toBe("scroll");
  expect(
    await screen.findAllByRole("region", { name: /^候选方案/ }),
  ).toHaveLength(4);

  fireEvent.click(screen.getByRole("button", { name: "展开聚焦 候选一" }));
  expect(grid().dataset.layout).toBe("focus");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(grid().dataset.layout).toBe("scroll");
  expect(
    await screen.findAllByRole("region", { name: /^候选方案/ }),
  ).toHaveLength(4);

  // Enable sync scroll and verify proportional scroll top propagation.
  fireEvent.click(screen.getByRole("button", { name: "同步滚动" }));
  expect(grid().dataset.syncScroll).toBe("true");
  await waitFor(() => {
    expect(grid().querySelectorAll(".conversation-scroll").length).toBe(4);
  });
  const scrollers = Array.from(
    grid().querySelectorAll<HTMLElement>(".conversation-scroll"),
  );
  for (const scroller of scrollers) {
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: 200,
    });
    scroller.scrollTop = 0;
  }
  scrollers[0].scrollTop = 400;
  fireEvent.scroll(scrollers[0]);
  expect(scrollers[1].scrollTop).toBeCloseTo(400, 1);
  expect(scrollers[2].scrollTop).toBeCloseTo(400, 1);
  expect(scrollers[3].scrollTop).toBeCloseTo(400, 1);
}, 20_000);

test("ratings and notes persist by comparisonId/taskId, stay compatible with blind mode, and export accurate Markdown report", async () => {
  useUiStore.getState().openCompare("cmp-demo-otp");
  render(<App />);

  const colAgy = await screen.findByRole("region", {
    name: "候选方案 Antigravity (agy)",
  });
  fireEvent.click(
    within(colAgy).getByRole("button", {
      name: "Antigravity (agy) 评分 4 星",
    }),
  );
  const noteText = "OTP 校验实现清晰，但需修复过期边界";
  const noteInput = within(colAgy).getByLabelText("Antigravity (agy) 评测备注");
  fireEvent.change(noteInput, { target: { value: noteText } });

  expect(loadCompareNotes("cmp-demo-otp")).toEqual({
    "task-cmp-agy": { rating: 4, note: noteText },
  });
  expect(
    JSON.parse(localStorage.getItem(COMPARE_NOTES_STORAGE_KEY) ?? "{}"),
  ).toMatchObject({
    "cmp-demo-otp": {
      "task-cmp-agy": { rating: 4, note: noteText },
    },
  });

  // Blind mode keeps the same taskId-scoped rating/note but masks identity.
  fireEvent.click(screen.getByRole("button", { name: "切换盲评模式" }));
  const blindColAgy = await screen.findByRole("region", {
    name: "候选方案 方案 A",
  });
  const blindNoteInput = within(blindColAgy).getByLabelText(
    "方案 A 评测备注",
  ) as HTMLInputElement;
  expect(blindNoteInput.value).toBe(noteText);
  expect(
    within(blindColAgy).getByRole("button", { name: "方案 A 评分 4 星" }),
  ).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "导出评测报告" }));
  const blindExportDialog = await screen.findByRole("dialog", {
    name: "导出 Markdown 评测报告",
  });
  const maskedReport = await waitFor(() => {
    const preview = within(blindExportDialog).getByLabelText(
      "Markdown 评测报告内容",
    );
    expect(preview.textContent).toContain("方案 A");
    return preview.textContent ?? "";
  });
  expect(maskedReport).not.toContain("Antigravity");
  expect(maskedReport).not.toContain("Codex");
  expect(maskedReport).not.toContain("gemini-4-neon");
  expect(maskedReport).not.toContain("gpt-5.3-codex");
  expect(maskedReport).toContain("4/5 ★★★★☆");
  expect(maskedReport).toContain(noteText);
  fireEvent.click(
    within(blindExportDialog).getByRole("button", { name: "关闭" }),
  );
  await waitFor(() => {
    expect(
      screen.queryByRole("dialog", { name: "导出 Markdown 评测报告" }),
    ).toBeNull();
  });

  // Revealing identities restores real labels while keeping the note attached.
  fireEvent.click(screen.getByRole("button", { name: "切换盲评模式" }));
  const revealedColAgy = await screen.findByRole("region", {
    name: "候选方案 Antigravity (agy)",
  });
  expect(
    (
      within(revealedColAgy).getByLabelText(
        "Antigravity (agy) 评测备注",
      ) as HTMLInputElement
    ).value,
  ).toBe(noteText);

  // Run unified verification so the report includes WP-117 results.
  const matrix = await screen.findByRole("region", { name: "验收对比矩阵" });
  fireEvent.click(within(matrix).getByRole("button", { name: "统一运行验收" }));
  await waitFor(() => {
    expect(within(matrix).getByText("3/4 通过")).toBeTruthy();
    expect(within(matrix).getByText("5/5 通过")).toBeTruthy();
  });

  fireEvent.click(screen.getByRole("button", { name: "导出评测报告" }));
  const exportDialog = await screen.findByRole("dialog", {
    name: "导出 Markdown 评测报告",
  });
  const report = await waitFor(() => {
    const preview = within(exportDialog).getByLabelText(
      "Markdown 评测报告内容",
    );
    expect(preview.textContent).toContain("Antigravity (agy)");
    return preview.textContent ?? "";
  });
  expect(report).toContain("多模型评测报告");
  expect(report).toContain("为登录流程补充 OTP 双因素校验");
  expect(report).toContain("提示词");
  expect(report).toContain("为登录流程补充 OTP 双因素校验，要求防时序攻击");
  expect(report).toContain("项目");
  expect(report).toContain("Braid");
  expect(report).toContain("基线分支");
  expect(report).toContain("main");
  expect(report).toContain("候选汇总对比表");
  expect(report).toContain("Antigravity (agy)");
  expect(report).toContain("gemini-4-neon");
  expect(report).toContain("Codex");
  expect(report).toContain("gpt-5.3-codex");
  expect(report).toContain("失败");
  expect(report).toContain("3/4 tests passed");
  expect(report).toContain("通过");
  expect(report).toContain("5/5 tests passed");
  expect(report).toContain("4/5 ★★★★☆");
  expect(report).toContain(noteText);
  expect(report).toContain("候选最终回复摘录");
  expect(report).toContain("方案一：独立模块化 OTP 校验");
  expect(report).toContain("方案二：防爆破 + 常量时间 OTP 校验");

  const writeText = vi.fn().mockResolvedValue(undefined);
  const originalClipboard = Object.getOwnPropertyDescriptor(
    navigator,
    "clipboard",
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  try {
    fireEvent.click(
      within(exportDialog).getByRole("button", { name: "复制 Markdown" }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(report);
    });
  } finally {
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  }

  const anchorClick = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
  fireEvent.click(
    within(exportDialog).getByRole("button", { name: "保存 .md 文件" }),
  );
  expect(anchorClick).toHaveBeenCalled();
}, 20_000);

test("deleting a comparison clears its persisted notes and arena preferences", async () => {
  const fresh = await useCompareStore.getState().create({
    workspaceId: "ws-braid",
    title: "删除清理持久化测试",
    approvalPolicy: "ask",
    useWorktree: false,
    baseBranch: null,
    initialPrompt: [{ text: { text: "测试删除对比时清理评分与布局偏好" } }],
    candidates: [
      { provider: "agy", model: "gemini-4-neon", label: "清理甲" },
      { provider: "codex", model: "gpt-5.3-codex", label: "清理乙" },
    ],
  });
  saveCompareNote(fresh.id, fresh.entries[0].taskId, {
    rating: 5,
    note: "持久化备注",
  });
  saveCompareArenaPrefs(fresh.id, {
    layoutMode: "grid",
    visibleCols: 4,
    gridLayout: "3x2",
    syncScroll: true,
    hiddenTaskIds: [fresh.entries[1].taskId],
    pinnedTaskId: fresh.entries[0].taskId,
  });
  expect(loadCompareNotes(fresh.id)[fresh.entries[0].taskId]).toEqual({
    rating: 5,
    note: "持久化备注",
  });

  await useCompareStore.getState().remove(fresh.id, false);
  expect(loadCompareNotes(fresh.id)).toEqual({});
  expect(loadCompareArenaPrefs(fresh.id)).toMatchObject({
    layoutMode: "scroll",
    syncScroll: false,
    hiddenTaskIds: [],
    pinnedTaskId: null,
  });
  const rawNotes = localStorage.getItem(COMPARE_NOTES_STORAGE_KEY) ?? "";
  const rawPrefs = localStorage.getItem(COMPARE_ARENA_PREFS_STORAGE_KEY) ?? "";
  expect(rawNotes).not.toContain(fresh.id);
  expect(rawPrefs).not.toContain(fresh.id);
}, 20_000);

test("compare notes and layout storage reject corrupt data with safe defaults", () => {
  localStorage.setItem(COMPARE_NOTES_STORAGE_KEY, "{not-json");
  expect(loadCompareNotes("cmp-x")).toEqual({});
  localStorage.setItem(
    COMPARE_NOTES_STORAGE_KEY,
    JSON.stringify({
      "cmp-a": { "task-1": { rating: 9, note: 123 } },
      "cmp-b": { "task-2": { rating: 3, note: "solid" } },
    }),
  );
  expect(loadCompareNotes("cmp-a")).toEqual({});
  expect(loadCompareNotes("cmp-b")).toEqual({
    "task-2": { rating: 3, note: "solid" },
  });

  localStorage.setItem(COMPARE_ARENA_PREFS_STORAGE_KEY, "[broken");
  expect(loadCompareArenaPrefs("cmp-x")).toMatchObject({
    layoutMode: "scroll",
    visibleCols: 3,
    gridLayout: "2x2",
    syncScroll: false,
    hiddenTaskIds: [],
    pinnedTaskId: null,
  });
  localStorage.setItem(
    COMPARE_ARENA_PREFS_STORAGE_KEY,
    JSON.stringify({
      "cmp-a": {
        layoutMode: "invalid",
        visibleCols: 99,
        gridLayout: "4x4",
        syncScroll: "yes",
        hiddenTaskIds: ["t1", "t1", 7],
        pinnedTaskId: 42,
      },
    }),
  );
  expect(loadCompareArenaPrefs("cmp-a")).toMatchObject({
    layoutMode: "scroll",
    visibleCols: 3,
    gridLayout: "2x2",
    syncScroll: false,
    hiddenTaskIds: ["t1"],
    pinnedTaskId: null,
  });
});
