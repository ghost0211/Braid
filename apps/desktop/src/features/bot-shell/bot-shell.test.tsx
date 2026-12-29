import type { BotSummary, Task, Workspace } from "@braid/protocol-ts";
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
import { AppShell } from "../../app/AppShell";
import {
  BOTS_NEW_COMMAND_ID,
  BOTS_OPEN_COMMAND_ID,
  BOTS_STOP_ALL_COMMAND_ID,
  getCommands,
} from "../../app/commands";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createMockApi } from "../../lib/ipc/mock";
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useApprovalsStore } from "../../stores/approvals";
import { useAttentionPrefsStore } from "../../stores/attention-prefs";
import { useBotsStore } from "../../stores/bots";
import { loadLayoutPrefs } from "../../stores/layout-prefs";
import { useProvidersStore } from "../../stores/providers";
import { useQuestionsStore } from "../../stores/questions";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { ApprovalBadge, ApprovalInbox } from "../approvals";
import { Sidebar } from "../sidebar";
import { BotWorkspaceHost } from "./BotWorkspaceHost";
import { openTaskFromBotRun } from "./navigation";
import { BOTS_SIDEBAR_GROUP_ID } from "./SidebarBotsSection";
import { createBotShellSyncController } from "./sync";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function makeBotSummary(
  overrides: Partial<BotSummary> & { id: string; name: string },
): BotSummary {
  const now = Date.now();
  return {
    revision: 1,
    avatar: "clipboardCheck",
    purpose: "Check handoffs",
    workspaceId: "ws-braid",
    workspaceName: "Braid",
    workspaceMissing: false,
    coordinatorProvider: "agy",
    workerCount: 2,
    enabled: true,
    archived: false,
    memoryRevision: "rev-0",
    pendingCount: 0,
    pendingActions: [],
    activeTaskIds: [],
    dailyUsage: {
      utcDay: "2026-12-29",
      resetsAt: now + 3_600_000,
      stepsUsed: 1,
      stepsLimit: 20,
      tokensUsed: 1200,
      tokenCompleteness: "complete",
    },
    createdAt: now - 100_000,
    updatedAt: now - 5_000,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  const now = Date.now();
  return {
    workspaceId: "ws-braid",
    title: `Task ${overrides.id}`,
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "high",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "/proj/braid",
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 1, additions: 12, deletions: 2 },
    pinned: false,
    archived: false,
    createdAt: now - 60_000,
    updatedAt: now - 10_000,
    lastEventSeq: 3,
    ...overrides,
  };
}

const sampleWorkspaces: Workspace[] = [
  {
    id: "ws-braid",
    name: "Braid",
    path: "D:/projects/Braid",
    defaultProvider: "agy",
    isGit: true,
    pinned: false,
    archived: false,
    createdAt: 1,
  },
];

let unbindAppearance: (() => void) | undefined;

beforeEach(async () => {
  localStorage.clear();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useBotsStore.getState().setApi(null);
  useBotsStore.getState().reset();
  useApprovalsStore.getState().reset();
  useQuestionsStore.getState().reset();
  useAttentionPrefsStore.getState().reset();
  useUiStore.setState(useUiStore.getInitialState());
  await useSettingsStore.getState().save({
    locale: "zh-CN",
    theme: "dark",
    onboarded: true,
  });
  unbindAppearance = bindAppearance();
});

afterEach(async () => {
  unbindAppearance?.();
  unbindAppearance = undefined;
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useBotsStore.getState().setApi(null);
  useBotsStore.getState().reset();
  useApprovalsStore.getState().reset();
  useQuestionsStore.getState().reset();
  useAttentionPrefsStore.getState().reset();
  useTasksStore.setState(useTasksStore.getInitialState());
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
  useUiStore.setState(useUiStore.getInitialState());
  await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
  localStorage.clear();
});

describe("WP-160 Sidebar collapsible My Bots entry", () => {
  test("persists collapse state, shows running/pending indicators, keeps empty state compact without crowding projects or scratch dock", () => {
    const projectTask = makeTask({ id: "t-proj", title: "项目任务 A" });
    const scratchTask = makeTask({
      id: "t-scratch",
      workspaceId: SCRATCH_WORKSPACE_ID,
      title: "自由聊天 1",
    });

    useWorkspacesStore.setState({ workspaces: sampleWorkspaces });
    useTasksStore.setState({ tasks: [projectTask, scratchTask], ready: true });
    useBotsStore.setState({ summaries: [], summariesReady: true });

    const { container } = render(
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>,
    );

    const botsSection = screen.getByTestId("sidebar-bots-section");
    const projectsScroll = container.querySelector(".sidebar-projects-scroll");
    const scratchDock = screen.getByRole("region", { name: "无项目会话" });

    // Compact empty state lives inside upper scroll area and never displaces Projects or Scratch dock.
    expect(botsSection.getAttribute("data-empty")).toBe("true");
    expect(projectsScroll?.contains(botsSection)).toBe(true);
    expect(projectsScroll?.contains(scratchDock)).toBe(false);
    expect(screen.getByRole("button", { name: "项目任务 A" })).toBeTruthy();
    expect(within(scratchDock).getByText("自由聊天 1")).toBeTruthy();

    // Quick "+" opens the global BotEditorDialog.
    fireEvent.click(
      within(botsSection).getByRole("button", { name: "新建 Bot" }),
    );
    expect(useUiStore.getState().botEditorDialogOpen).toBe(true);

    // Populate an active Bot with pending actions -> indicators appear.
    act(() => {
      const now = Date.now();
      useBotsStore.setState({
        summaries: [
          makeBotSummary({
            id: "bot-active",
            name: "交接检查员",
            pendingCount: 2,
            pendingKind: "planConfirm",
            pendingActions: [
              {
                kind: "planConfirm",
                botId: "bot-active",
                runId: "run-a",
                createdAt: now - 2_000,
              },
              {
                kind: "reviewAccept",
                botId: "bot-active",
                runId: "run-prev",
                createdAt: now - 4_000,
              },
            ],
            currentRun: {
              id: "run-a",
              botId: "bot-active",
              requestId: "req-a",
              revision: 1,
              mode: "plan",
              goalPreview: "检查交接",
              status: "awaitingPlan",
              stepCount: 1,
              completedStepCount: 1,
              pendingCount: 1,
              pendingKind: "planConfirm",
              taskIds: [],
              activeTaskIds: [],
              verificationStatus: "unverified",
              createdAt: now - 5_000,
              updatedAt: now - 1_000,
            },
          }),
        ],
      });
    });

    expect(
      within(botsSection).getByTestId("sidebar-bots-running"),
    ).toBeTruthy();
    expect(
      within(botsSection).getByTestId("sidebar-bots-pending").textContent,
    ).toBe("2");

    // Clicking the Bot row opens Bots view directly with that Bot & Run.
    fireEvent.click(
      within(botsSection).getByRole("button", { name: /交接检查员/ }),
    );
    expect(useUiStore.getState().view).toBe("bots");
    expect(useUiStore.getState().selectedBotId).toBe("bot-active");
    expect(useUiStore.getState().selectedBotRunId).toBe("run-a");

    // Collapsing persists in layout-prefs and hides inline rows while keeping header indicators.
    const toggle = within(botsSection).getByRole("button", {
      name: /展开或收起我的 Bots/,
    });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(loadLayoutPrefs().collapsedGroups).toContain(BOTS_SIDEBAR_GROUP_ID);
    expect(
      within(botsSection).queryByRole("button", { name: /交接检查员/ }),
    ).toBeNull();
    expect(
      within(botsSection).getByTestId("sidebar-bots-pending").textContent,
    ).toBe("2");
  });
});

describe("WP-160 Unified Inbox deduplication, shortcut guard & scoped Stop All Bots", () => {
  test("deduplicates Bot approvals/questions, keeps badge count strictly equal to list length, blocks Y/A/N from confirming plans or accepting runs", async () => {
    const confirmPlanSpy = vi.spyOn(api, "botPlanConfirm");
    const acceptRunSpy = vi.spyOn(api, "botRunAccept");
    const cancelRunSpy = vi.spyOn(api, "botRunCancel");
    const respondApprovalSpy = vi
      .spyOn(api, "approvalRespond")
      .mockResolvedValue(undefined);
    vi.spyOn(api, "approvalListPending").mockResolvedValue([]);
    vi.spyOn(api, "questionListPending").mockResolvedValue([]);

    const now = Date.now();
    useWorkspacesStore.setState({ workspaces: sampleWorkspaces });
    useTasksStore.setState({
      tasks: [
        makeTask({
          id: "t-bot-app",
          title: "Bot 子任务审批",
          status: "awaitingApproval",
        }),
        makeTask({
          id: "t-bot-q",
          title: "Bot 子任务问卷",
          status: "running",
        }),
      ],
      ready: true,
    });
    useApprovalsStore.setState({
      pending: [
        {
          taskId: "t-bot-app",
          taskTitle: "Bot 子任务审批",
          provider: "agy",
          requestId: "req-shared-app",
          title: "运行命令：pnpm test",
          detail: null,
          options: [
            { id: "allow", label: "Allow", kind: "allowOnce" },
            { id: "allow_always", label: "Always Allow", kind: "allowAlways" },
            { id: "deny", label: "Deny", kind: "rejectOnce" },
          ],
          requestedAt: now - 50_000,
        },
      ],
      ready: true,
    });
    useQuestionsStore.setState({
      pending: [
        {
          taskId: "t-bot-q",
          taskTitle: "Bot 子任务问卷",
          provider: "codex",
          requestId: "req-shared-q",
          itemId: "item-q",
          title: "确认检查范围",
          mode: "blockingRpc",
          questions: [
            {
              id: "q1",
              header: "范围",
              prompt: "是否包含慢测试？",
              options: [
                { id: "no", label: "否", description: null, recommended: true },
              ],
              allowOther: false,
              multiSelect: false,
              isSecret: false,
            },
          ],
          requestedAt: now - 40_000,
        },
      ],
      ready: true,
    });

    // Bot summaries include the SAME approval & question (by taskId/turnId/requestId)
    // PLUS 1 planConfirm, 1 reviewAccept, and 1 reconcile.
    useBotsStore.setState({
      summariesReady: true,
      summaries: [
        makeBotSummary({
          id: "bot-guard",
          name: "交接检查员",
          pendingCount: 5,
          pendingActions: [
            {
              kind: "approval",
              botId: "bot-guard",
              runId: "run-1",
              stepId: "s-1",
              taskId: "t-bot-app",
              turnId: "turn-1",
              requestId: "req-shared-app",
              createdAt: now - 50_000,
            },
            {
              kind: "question",
              botId: "bot-guard",
              runId: "run-1",
              stepId: "s-2",
              taskId: "t-bot-q",
              turnId: "turn-2",
              requestId: "req-shared-q",
              createdAt: now - 40_000,
            },
            {
              kind: "planConfirm",
              botId: "bot-guard",
              runId: "run-plan",
              createdAt: now - 30_000,
            },
            {
              kind: "reconcile",
              botId: "bot-guard",
              runId: "run-rec",
              createdAt: now - 20_000,
            },
            {
              kind: "reviewAccept",
              botId: "bot-guard",
              runId: "run-rev",
              createdAt: now - 10_000,
            },
          ],
          currentRun: {
            id: "run-plan",
            botId: "bot-guard",
            requestId: "req-plan",
            revision: 1,
            mode: "plan",
            goalPreview: "核对 WP-160 交付物",
            status: "awaitingPlan",
            stepCount: 1,
            completedStepCount: 1,
            pendingCount: 1,
            pendingKind: "planConfirm",
            taskIds: [],
            activeTaskIds: [],
            verificationStatus: "unverified",
            createdAt: now - 35_000,
            updatedAt: now - 30_000,
          },
        }),
      ],
    });

    const onClose = vi.fn();
    render(
      <TooltipProvider>
        <ApprovalBadge />
        <ApprovalInbox onClose={onClose} />
        <ToastViewport />
      </TooltipProvider>,
    );

    const badge = screen.getByRole("button", { name: /5 条待审批或问卷/ });
    const inbox = screen.getByRole("region", { name: "审批收件箱" });
    const rows = within(inbox).getAllByRole("listitem");

    // Strictly 5 rows (1 approval + 1 question + 1 planConfirm + 1 reconcile + 1 reviewAccept) — ZERO duplicates!
    expect(badge.dataset.count).toBe("5");
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.dataset.kind)).toEqual([
      "approval",
      "question",
      "botPlanConfirm",
      "botReconcile",
      "botReviewAccept",
    ]);

    // Move keyboard selection down to botPlanConfirm (index 2).
    fireEvent.keyDown(inbox, { key: "ArrowDown" }); // question
    fireEvent.keyDown(inbox, { key: "ArrowDown" }); // botPlanConfirm
    expect(rows[2].getAttribute("data-active")).toBe("true");

    // Press Y / A / N on botPlanConfirm -> MUST NOT confirm plan, cancel run, or respond to approval!
    fireEvent.keyDown(inbox, { key: "y" });
    fireEvent.keyDown(inbox, { key: "Y" });
    fireEvent.keyDown(inbox, { key: "a" });
    fireEvent.keyDown(inbox, { key: "n" });
    expect(confirmPlanSpy).not.toHaveBeenCalled();
    expect(acceptRunSpy).not.toHaveBeenCalled();
    expect(cancelRunSpy).not.toHaveBeenCalled();
    expect(respondApprovalSpy).not.toHaveBeenCalled();

    // Move to botReconcile (index 3) and botReviewAccept (index 4) -> Y / A / N still blocked!
    fireEvent.keyDown(inbox, { key: "ArrowDown" });
    fireEvent.keyDown(inbox, { key: "y" });
    fireEvent.keyDown(inbox, { key: "ArrowDown" });
    fireEvent.keyDown(inbox, { key: "y" });
    expect(confirmPlanSpy).not.toHaveBeenCalled();
    expect(acceptRunSpy).not.toHaveBeenCalled();
    expect(respondApprovalSpy).not.toHaveBeenCalled();

    // Move back up to row 0 (approval) -> Y still works on the real tool approval!
    fireEvent.keyDown(inbox, { key: "ArrowUp" });
    fireEvent.keyDown(inbox, { key: "ArrowUp" });
    fireEvent.keyDown(inbox, { key: "ArrowUp" });
    fireEvent.keyDown(inbox, { key: "ArrowUp" });
    expect(rows[0].getAttribute("data-active")).toBe("true");
    fireEvent.keyDown(inbox, { key: "y" });
    expect(respondApprovalSpy).toHaveBeenCalledWith(
      "t-bot-app",
      "req-shared-app",
      "allow",
    );

    // Clicking "前往审阅计划" jumps directly to the Bot Run instead of auto-confirming.
    fireEvent.click(
      within(rows[2]).getByRole("button", { name: "前往审阅计划" }),
    );
    expect(useUiStore.getState().view).toBe("bots");
    expect(useUiStore.getState().selectedBotId).toBe("bot-guard");
    expect(useUiStore.getState().selectedBotRunId).toBe("run-plan");
    expect(confirmPlanSpy).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("renders scoped Stop All Bots control with explicit disclaimer and reports requested/unverified counts", async () => {
    const stopAllSpy = vi.spyOn(api, "botStopAll").mockResolvedValue({
      requestedAt: Date.now(),
      items: [],
      requestedCount: 2,
      unverifiedCount: 1,
    });
    vi.spyOn(api, "botList").mockResolvedValue([]);

    useBotsStore.setState({
      summariesReady: true,
      summaries: [
        makeBotSummary({
          id: "bot-running",
          name: "运行中 Bot",
          currentRun: {
            id: "run-exec",
            botId: "bot-running",
            requestId: "req-exec",
            revision: 1,
            mode: "plan",
            goalPreview: "执行检查",
            status: "executing",
            stepCount: 2,
            completedStepCount: 0,
            pendingCount: 0,
            taskIds: ["t-w1"],
            activeTaskIds: ["t-w1"],
            verificationStatus: "unverified",
            createdAt: Date.now() - 5_000,
            updatedAt: Date.now() - 1_000,
          },
          activeTaskIds: ["t-w1"],
        }),
      ],
    });

    render(
      <TooltipProvider>
        <ApprovalInbox autoFocus={false} />
        <ToastViewport />
      </TooltipProvider>,
    );

    const stopBar = screen.getByTestId("bot-stop-all-bar");
    expect(stopBar.textContent).toContain(
      "仅取消 Bot 托管的活动回合，不影响普通项目与自由聊天会话",
    );

    fireEvent.click(
      within(stopBar).getByRole("button", { name: "停止全部 Bot" }),
    );

    await waitFor(() => expect(stopAllSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(stopBar.textContent).toContain("已请求停止 2 项，待核实 1 项"),
    );
  });
});

describe("WP-160 AppShell mounting, commands, bidirectional jump & missing Task fallback", () => {
  test("registers bot palette commands, mounts Bots workspace via rail without duplicate list, jumps to Task/Diff and returns to origin Run", async () => {
    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: structuredClone(seed.tasks),
      ready: true,
    });
    await useProvidersStore.getState().load();

    const botMemoryGetSpy = vi.spyOn(api, "botMemoryGet");

    render(
      <TooltipProvider>
        <AppShell ipc="mock" />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Command palette commands are registered and bilingual.
    const cmdIds = getCommands().map((cmd) => cmd.id);
    expect(cmdIds).toContain(BOTS_OPEN_COMMAND_ID);
    expect(cmdIds).toContain(BOTS_NEW_COMMAND_ID);
    expect(cmdIds).toContain(BOTS_STOP_ALL_COMMAND_ID);

    // Clicking Bots button on left rail mounts BotSidebar + BotWorkspaceHost (no duplicate BotList panel).
    const rail = screen.getByRole("navigation", { name: "主导航" });
    fireEvent.click(within(rail).getByRole("button", { name: "我的 Bots" }));

    await waitFor(() => {
      expect(useUiStore.getState().view).toBe("bots");
      expect(
        screen.getByRole("complementary", { name: "Bot 列表" }),
      ).toBeTruthy();
      expect(screen.getByRole("region", { name: "Bot 工作区" })).toBeTruthy();
    });

    // Only one Bot list exists (SecondarySidebar, NOT duplicated inside BotsView).
    expect(
      screen.getAllByRole("complementary", { name: "Bot 列表" }),
    ).toHaveLength(1);
    // Mounting shell and sidebar never fetched botMemoryGet!
    expect(botMemoryGetSpy).not.toHaveBeenCalled();

    // Jump from a Bot Run to an existing Task -> BotReturnBanner renders with View Diff & Return buttons.
    const existingTask = seed.tasks[0];
    const ok = await act(async () =>
      openTaskFromBotRun({
        taskId: existingTask.id,
        botId: "01JBOT00000000000000000001",
        botName: "交接检查员",
        runId: "01JRUN00000000000000000000",
        tab: "chat",
      }),
    );
    expect(ok).toBe(true);
    expect(useUiStore.getState().view).toBe("main");
    expect(useUiStore.getState().selectedTaskId).toBe(existingTask.id);

    const banner = await screen.findByTestId("bot-return-banner");
    expect(banner.textContent).toContain("交接检查员");
    expect(banner.textContent).toContain("在原会话继续不计入本 Run");

    // Clicking "查看 Diff" opens right panel Changes tab.
    fireEvent.click(within(banner).getByRole("button", { name: "查看 Diff" }));
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightTab).toBe("changes");

    // Clicking "返回原 Bot Run" returns cleanly to Bots workspace & originating Run.
    fireEvent.click(
      within(banner).getByRole("button", { name: "返回原 Bot Run" }),
    );
    await waitFor(() => {
      expect(useUiStore.getState().view).toBe("bots");
      expect(useUiStore.getState().selectedBotId).toBe(
        "01JBOT00000000000000000001",
      );
      expect(useUiStore.getState().selectedBotRunId).toBe(
        "01JRUN00000000000000000000",
      );
    });

    // Jumping to a deleted / missing Task degrades gracefully without crashing the shell.
    const missingOk = await act(async () =>
      openTaskFromBotRun({
        taskId: "task-deleted-gone-404",
        botId: "01JBOT00000000000000000001",
        botName: "交接检查员",
        runId: "01JRUN00000000000000000000",
      }),
    );
    expect(missingOk).toBe(false);
    expect(useUiStore.getState().view).toBe("bots");
    const missingBanner = await screen.findByTestId("bot-missing-task-banner");
    expect(missingBanner.textContent).toContain("task-deleted-gone-404");

    fireEvent.click(
      within(missingBanner).getByRole("button", { name: "知道了" }),
    );
    expect(screen.queryByTestId("bot-missing-task-banner")).toBeNull();
  });

  test("uses design tokens exclusively in bot-shell.css and switches labels cleanly to English", async () => {
    const css = await readLocalText("./bot-shell.css");
    // Zero hardcoded hex or raw rgb/rgba color literals in bot-shell.css.
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);

    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    useWorkspacesStore.setState({ workspaces: sampleWorkspaces });
    useTasksStore.setState({ tasks: [makeTask({ id: "t-en" })], ready: true });
    useBotsStore.setState({ summaries: [], summariesReady: true });

    render(
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>,
    );

    const botsSection = screen.getByTestId("sidebar-bots-section");
    expect(within(botsSection).getByText("My Bots")).toBeTruthy();
    expect(
      within(botsSection).getByRole("button", { name: "New Bot" }),
    ).toBeTruthy();
    expect(
      within(botsSection).getByRole("button", { name: /No bots yet/ }),
    ).toBeTruthy();
  });

  test("preserves ordinary projects, scratch chat and approvals inbox when botList fails", async () => {
    vi.spyOn(api, "botList").mockRejectedValue(
      new Error("bot_list backend unavailable"),
    );
    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: [
        ...structuredClone(seed.tasks),
        makeTask({
          id: "t-scratch-ok",
          workspaceId: SCRATCH_WORKSPACE_ID,
          title: "普通自由聊天正常",
        }),
      ],
      ready: true,
    });
    const ordinaryApproval = {
      taskId: seed.tasks[0].id,
      taskTitle: seed.tasks[0].title,
      provider: "agy",
      requestId: "req-ordinary-1",
      title: "运行普通命令：pnpm lint",
      detail: null,
      options: [
        { id: "allow", label: "Allow", kind: "allowOnce" as const },
        { id: "deny", label: "Deny", kind: "rejectOnce" as const },
      ],
      requestedAt: Date.now() - 10_000,
    };
    vi.spyOn(api, "approvalListPending").mockResolvedValue([ordinaryApproval]);
    vi.spyOn(api, "questionListPending").mockResolvedValue([]);
    useApprovalsStore.setState({
      pending: [ordinaryApproval],
      ready: true,
    });

    render(
      <TooltipProvider>
        <AppShell ipc="mock" />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Wait for initial botList error to settle into SidebarBotsSection retry bar.
    await waitFor(() =>
      expect(screen.getByText("Bots 列表加载失败")).toBeTruthy(),
    );

    // Ordinary project tasks, scratch chat, and approval inbox continue working without disruption.
    const sidebar = screen.getByRole("complementary", { name: "任务侧栏" });
    expect(within(sidebar).getByText("普通自由聊天正常")).toBeTruthy();
    expect(within(sidebar).getByText(seed.tasks[0].title)).toBeTruthy();

    const rail = screen.getByRole("navigation", { name: "主导航" });
    const inboxBtn = within(rail).getByRole("button", { name: /审批收件箱/ });
    expect(Number(inboxBtn.dataset.count)).toBeGreaterThanOrEqual(1);
    fireEvent.click(inboxBtn);
    const inbox = await screen.findByRole("region", { name: "审批收件箱" });
    expect(within(inbox).getByText("运行普通命令：pnpm lint")).toBeTruthy();
  });

  test("BUG-01 host integration: BotWorkspaceHost syncs selectedBotRunId on startRun, renders async plan without events, and syncs terminal state after switching away and back", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "主机同步检查员",
      avatar: "clipboardCheck",
      purpose: "Verify BotWorkspaceHost + sync controller end-to-end",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    useBotsStore.getState().setApi(mock);
    useUiStore.setState({
      view: "bots",
      selectedBotId: bot.id,
      selectedBotRunId: null,
      selectedBotTab: "chat",
    });

    const controller = createBotShellSyncController({
      client: mock,
      pollIntervalMs: 40,
      eventCoalesceMs: 15,
    });
    controller.start();

    const { rerender } = render(
      <TooltipProvider>
        <BotWorkspaceHost />
        <ToastViewport />
      </TooltipProvider>,
    );

    await screen.findByRole("heading", { level: 1, name: "主机同步检查员" });
    expect(useUiStore.getState().selectedBotRunId).toBeNull();

    // Start async split-plan delegation -> ui.selectedBotRunId immediately synchronizes!
    fireEvent.click(screen.getByRole("button", { name: "拆分任务" }));
    fireEvent.change(screen.getByLabelText("委托目标"), {
      target: {
        value:
          "[mock:async-plan] [mock:async-exec] [mock:silent-async] 主机联调",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "发起委托" }));

    await waitFor(() => {
      expect(useUiStore.getState().selectedBotRunId).not.toBeNull();
    });
    const runId = useUiStore.getState().selectedBotRunId as string;
    expect(useBotsStore.getState().selectedRunId).toBe(runId);

    // Advance async transition -> .bots-plan-card renders automatically!
    act(() => {
      expect(mock.advanceAsyncTransitions(runId)).toBe(1);
    });
    await waitFor(() => {
      expect(document.querySelector(".bots-plan-card")).not.toBeNull();
    });

    // Confirm plan -> navigate away to main view (unmounting BotWorkspaceHost) while executing!
    fireEvent.click(screen.getByRole("button", { name: /确认并派发/ }));
    await waitFor(() => {
      expect(useBotsStore.getState().runsById[runId]?.status).toBe("executing");
    });

    act(() => {
      useUiStore.getState().setView("main");
    });
    rerender(
      <TooltipProvider>
        <div data-testid="other-view">Main View</div>
        <ToastViewport />
      </TooltipProvider>,
    );

    // Run settles to review while user is away -> background sync updates cache and stops polling!
    act(() => {
      expect(mock.advanceAsyncTransitions(runId)).toBe(1);
    });
    await waitFor(() => {
      expect(useBotsStore.getState().runsById[runId]?.status).toBe("review");
      expect(controller.getDebugState().hasPollTimer).toBe(false);
    });

    // Switch back to Bots workspace -> completed review result renders immediately!
    act(() => {
      useUiStore.getState().openBots(bot.id, runId, "chat");
    });
    rerender(
      <TooltipProvider>
        <BotWorkspaceHost />
        <ToastViewport />
      </TooltipProvider>,
    );
    expect(
      await screen.findByRole("button", { name: "标记已验收" }),
    ).toBeTruthy();

    controller.dispose();
  });
});
