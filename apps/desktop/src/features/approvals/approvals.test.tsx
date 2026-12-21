import type {
  PendingQuestion,
  PermissionOption,
  Task,
  Workspace,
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
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getCommands } from "../../app/commands";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useApprovalsStore } from "../../stores/approvals";
import {
  DEFAULT_STALL_THRESHOLD_MS,
  useAttentionPrefsStore,
} from "../../stores/attention-prefs";
import { useQuestionsStore } from "../../stores/questions";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { ConversationView } from "../conversation";
import { ApprovalBadge } from "./ApprovalBadge";
import { ApprovalCard, type ApprovalCardProps } from "./ApprovalCard";
import { ApprovalInbox } from "./ApprovalInbox";

const threeOptions: PermissionOption[] = [
  { id: "allow_once", label: "允许一次", kind: "allowOnce" },
  { id: "allow_always", label: "总是允许", kind: "allowAlways" },
  { id: "reject_once", label: "拒绝", kind: "rejectOnce" },
];

const agyOptions: PermissionOption[] = [
  { id: "allow", label: "Allow", kind: "allowOnce" },
  { id: "deny", label: "Deny", kind: "rejectOnce" },
];

function makeCardProps(
  overrides: Partial<ApprovalCardProps> = {},
): ApprovalCardProps {
  return {
    taskId: "task-unit",
    taskTitle: "单元测试任务",
    provider: "agy",
    requestId: "req-unit-1",
    itemId: null,
    title: "运行命令：pnpm test",
    detail: "运行项目测试套件",
    options: agyOptions,
    requestedAt: 1_796_364_000_000,
    resolution: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  useApprovalsStore.getState().reset();
  useQuestionsStore.getState().reset();
  useAttentionPrefsStore.getState().reset();
  useTasksStore.setState({ tasks: [], ready: false });
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
  useTranscriptStore.setState({ tasks: {} });
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    paletteOpen: false,
    rightPanelPayload: undefined,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ApprovalCard", () => {
  test("renders command block, diff summary/preview, and invokes api.approvalRespond without mutating transcript store", async () => {
    const respondSpy = vi
      .spyOn(api, "approvalRespond")
      .mockResolvedValue(undefined);

    const diff = [
      "--- a/src/auth/login.ts",
      "+++ b/src/auth/login.ts",
      "@@ -1,2 +1,3 @@",
      "-oldLine()",
      "+newLine()",
      "+extraLine()",
    ].join("\n");

    const baseTranscript = createTranscriptState("task-unit");
    useTranscriptStore.setState((state) => ({
      tasks: { ...state.tasks, "task-unit": baseTranscript },
    }));

    render(
      <ApprovalCard
        {...makeCardProps({
          title: "编辑 src/auth/login.ts",
          detail: diff,
          options: threeOptions,
        })}
      />,
    );

    expect(screen.getByText("+2")).toBeTruthy();
    expect(screen.getByText("−1")).toBeTruthy();

    const toggle = screen.getByRole("button", { name: /查看 diff/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("+newLine()")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "在右侧「变更」面板查看" }),
    );
    expect(useUiStore.getState().rightTab).toBe("changes");
    expect(useUiStore.getState().rightPanelPayload).toEqual({
      path: "src/auth/login.ts",
    });

    fireEvent.click(screen.getByRole("button", { name: /总是允许/ }));
    expect(respondSpy).toHaveBeenCalledWith(
      "task-unit",
      "req-unit-1",
      "allow_always",
    );
    // Transcript store remains untouched by ApprovalCard itself.
    expect(useTranscriptStore.getState().tasks["task-unit"]).toBe(
      baseTranscript,
    );
  });

  test("handles Y / A / N only when focused, ignores unavailable option kinds, and ignores typing in inputs", () => {
    const respondSpy = vi
      .spyOn(api, "approvalRespond")
      .mockResolvedValue(undefined);

    render(
      <div>
        <textarea aria-label="外部输入" />
        <ApprovalCard {...makeCardProps({ options: agyOptions })} />
      </div>,
    );

    const card = screen.getByRole("article", { name: /需要审批/ });
    const textarea = screen.getByRole("textbox", { name: "外部输入" });

    // Typing inside an external textarea never triggers approval shortcuts.
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "y" });
    expect(respondSpy).not.toHaveBeenCalled();

    // Focusing the card activates shortcuts, but 'a' is ignored when allowAlways is absent.
    card.focus();
    fireEvent.keyDown(card, { key: "a" });
    expect(respondSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(card, { key: "n" });
    expect(respondSpy).toHaveBeenCalledTimes(1);
    expect(respondSpy).toHaveBeenCalledWith("task-unit", "req-unit-1", "deny");
  });

  test("auto-focuses only the earliest pending card in the active task and respects active text input", () => {
    useUiStore.setState({ view: "main", selectedTaskId: "task-unit" });
    useApprovalsStore.setState({
      pending: [
        {
          taskId: "task-unit",
          taskTitle: "单元测试任务",
          provider: "agy",
          requestId: "req-1",
          title: "第一条审批",
          detail: null,
          options: agyOptions,
          requestedAt: 1000,
        },
        {
          taskId: "task-unit",
          taskTitle: "单元测试任务",
          provider: "agy",
          requestId: "req-2",
          title: "第二条审批",
          detail: null,
          options: agyOptions,
          requestedAt: 2000,
        },
      ],
    });

    render(
      <div>
        <ApprovalCard
          {...makeCardProps({ requestId: "req-1", title: "第一条审批" })}
        />
        <ApprovalCard
          {...makeCardProps({ requestId: "req-2", title: "第二条审批" })}
        />
      </div>,
    );

    const first = screen.getByRole("article", { name: "需要审批：第一条审批" });
    expect(document.activeElement).toBe(first);
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  });

  test("renders resolved approvals as a single collapsed row with policy badge", () => {
    const { rerender } = render(
      <ApprovalCard
        {...makeCardProps({
          options: threeOptions,
          resolution: { optionId: "allow_always", byPolicy: true },
        })}
      />,
    );

    expect(screen.getByText(/已允许（总是）/)).toBeTruthy();
    expect(screen.getByText(/策略自动/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /允许一次/ })).toBeNull();

    rerender(
      <ApprovalCard
        {...makeCardProps({
          options: threeOptions,
          resolution: { optionId: "reject_once", byPolicy: false },
        })}
      />,
    );

    expect(screen.getByText(/已拒绝/)).toBeTruthy();
    expect(screen.queryByText(/策略自动/)).toBeNull();
  });
});

describe("ApprovalBadge, ApprovalInbox & mock permission flows", () => {
  test("supports keyboard navigation and Y / A / N in ApprovalInbox and shows empty state after all are handled", async () => {
    const respondSpy = vi
      .spyOn(api, "approvalRespond")
      .mockImplementation(async (taskId, requestId, optionId) => {
        useApprovalsStore.getState().applyEvent({
          taskId,
          seq: 99,
          ts: Date.now(),
          turnId: "t1",
          event: {
            type: "permissionResolved",
            requestId,
            optionId,
            byPolicy: false,
          },
        });
      });

    useApprovalsStore.setState({
      pending: [
        {
          taskId: "task-a",
          taskTitle: "任务 A",
          provider: "agy",
          requestId: "r-a",
          title: "运行命令：pnpm lint",
          detail: null,
          options: agyOptions,
          requestedAt: 1000,
        },
        {
          taskId: "task-b",
          taskTitle: "任务 B",
          provider: "codex",
          requestId: "r-b",
          title: "运行命令：git push",
          detail: null,
          options: threeOptions,
          requestedAt: 2000,
        },
      ],
      ready: true,
    });

    render(<ApprovalInbox />);
    const inbox = screen.getByRole("region", { name: "审批收件箱" });
    expect(document.activeElement).toBe(inbox);

    const items = within(inbox).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0].getAttribute("data-active")).toBe("true");

    // First item is agy (no allowAlways), so 'a' does nothing.
    fireEvent.keyDown(inbox, { key: "a" });
    expect(respondSpy).not.toHaveBeenCalled();

    // Move down to second item (has allowAlways) and press 'A'.
    fireEvent.keyDown(inbox, { key: "ArrowDown" });
    expect(items[1].getAttribute("data-active")).toBe("true");
    fireEvent.keyDown(inbox, { key: "A" });
    await waitFor(() =>
      expect(respondSpy).toHaveBeenCalledWith("task-b", "r-b", "allow_always"),
    );

    await waitFor(() =>
      expect(within(inbox).getAllByRole("listitem")).toHaveLength(1),
    );

    // Handle remaining item with 'N'.
    fireEvent.keyDown(inbox, { key: "n" });
    await waitFor(() =>
      expect(respondSpy).toHaveBeenCalledWith("task-a", "r-a", "deny"),
    );

    await waitFor(() =>
      expect(within(inbox).getByText("没有待审批项")).toBeTruthy(),
    );
  });

  test("runs real mockApi multi-task approval inbox, keyboard playback continuation, and fullAuto policy collapse", async () => {
    const disconnectTasks = useTasksStore.getState().connect();
    await useTasksStore.getState().load();

    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);

    // Create two fresh tasks on the real mockApi: one 'ask' and one 'fullAuto'.
    const askTask = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      useWorktree: false,
      title: "联调审批任务",
      initialPrompt: [],
    });
    const fullAutoTask = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "auto",
      effort: "low",
      approvalPolicy: "fullAuto",
      useWorktree: false,
      title: "全自动策略任务",
      initialPrompt: [],
    });
    useTasksStore.getState().upsert(askTask);
    useTasksStore.getState().upsert(fullAutoTask);

    // Stay on fullAutoTask while triggering /mock permission on askTask to verify background toast + 2-item inbox.
    useUiStore.setState({ view: "main", selectedTaskId: fullAutoTask.id });

    render(
      <TooltipProvider>
        <ApprovalBadge />
        <ConversationView />
        <ToastViewport />
      </TooltipProvider>,
    );

    const badge = screen.getByRole("button", { name: /待审批/ });
    // Seeded task-awaiting (r-seed-1) starts as 1 pending approval.
    await waitFor(() => expect(badge.dataset.count).toBe("1"));

    // Trigger /mock permission on askTask -> count becomes 2 and approval toast appears.
    await act(async () => {
      await api.taskPrompt(askTask.id, [
        { text: { text: "/mock permission" } },
      ]);
    });

    await waitFor(() => expect(badge.dataset.count).toBe("2"), {
      timeout: 5000,
    });
    const approvalToast = screen
      .getByText(/需要审批 · 运行数据库迁移预检脚本：运行命令/)
      .closest(".ui-toast");
    expect(approvalToast?.getAttribute("data-tone")).toBe("approval");

    // Open ApprovalInbox popover via badge click, navigate to askTask's approval, approve with Y.
    fireEvent.click(badge);
    const inbox = await screen.findByRole("region", { name: "审批收件箱" });
    const approvalRows = within(inbox)
      .getAllByRole("listitem")
      .filter((row) => row.dataset.kind === "approval");
    expect(approvalRows).toHaveLength(2);

    // ArrowDown to select the newer approval (askTask), then press Y to approve.
    fireEvent.keyDown(inbox, { key: "ArrowDown" });
    fireEvent.keyDown(inbox, { key: "y" });

    // Count drops from 2 to 1, background toast auto-dismisses, and askTask playback continues to completion.
    await waitFor(() => expect(badge.dataset.count).toBe("1"), {
      timeout: 5000,
    });
    expect(
      screen.queryByText(/需要审批 · 运行数据库迁移预检脚本：运行命令/),
    ).toBeNull();
    await waitFor(
      async () => {
        const updated = await api.taskGet(askTask.id);
        expect(updated.status).toBe("idle");
      },
      { timeout: 5000 },
    );

    // Close inbox, then run /mock permission on fullAutoTask -> auto-resolved with byPolicy: true.
    fireEvent.keyDown(inbox, { key: "Escape" });

    await act(async () => {
      await api.taskPrompt(fullAutoTask.id, [
        { text: { text: "/mock permission" } },
      ]);
    });

    await waitFor(
      async () => {
        const updated = await api.taskGet(fullAutoTask.id);
        expect(updated.status).toBe("idle");
      },
      { timeout: 5000 },
    );
    // Badge count stays 1 (fullAuto did not queue pending approval).
    expect(badge.dataset.count).toBe("1");

    // ConversationView renders the policy auto-resolved collapsed row in DOM and transcript.
    expect(
      await screen.findByText(/策略自动/, {}, { timeout: 5000 }),
    ).toBeTruthy();
    await waitFor(() => {
      const state = useTranscriptStore.getState().tasks[fullAutoTask.id];
      const permission = state?.items.find(
        (item) => item.kind === "permission",
      );
      expect(permission?.kind).toBe("permission");
      if (permission?.kind === "permission") {
        expect(permission.resolution).toEqual({
          optionId: "allow",
          byPolicy: true,
        });
      }
    });

    // Clean up temporary tasks so the shared mockApi singleton stays clean.
    await api.taskDelete(askTask.id);
    await api.taskDelete(fullAutoTask.id);
    disconnectTasks();
  }, 15_000);

  test("auto-focuses ApprovalCard inside ConversationView for /mock permission and continues playback on keyboard Y", async () => {
    const disconnectTasks = useTasksStore.getState().connect();
    await useTasksStore.getState().load();

    // Notify TanStack Virtual of a non-zero scroll viewport in jsdom.
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      bottom: 600,
      right: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const task = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      useWorktree: false,
      title: "会话流审批验证",
      initialPrompt: [],
    });
    useTasksStore.getState().upsert(task);
    useUiStore.setState({ view: "main", selectedTaskId: task.id });

    render(
      <TooltipProvider>
        <ApprovalBadge />
        <ConversationView />
      </TooltipProvider>,
    );

    await act(async () => {
      await api.taskPrompt(task.id, [{ text: { text: "/mock permission" } }]);
    });

    // ApprovalCard renders in ConversationView and receives automatic focus.
    const card = await screen.findByRole(
      "article",
      { name: /需要审批：运行命令：node scripts\/check-migration\.mjs/ },
      { timeout: 5000 },
    );
    expect(document.activeElement).toBe(card);
    expect(
      within(card).getByText("node scripts/check-migration.mjs --dry-run"),
    ).toBeTruthy();

    // Pressing Y approves the request and lets playback resume through completion.
    fireEvent.keyDown(card, { key: "Y" });

    await waitFor(
      () => {
        expect(screen.queryByRole("article", { name: /需要审批/ })).toBeNull();
      },
      { timeout: 5000 },
    );
    await waitFor(
      async () => {
        const updated = await api.taskGet(task.id);
        expect(updated.status).toBe("idle");
      },
      { timeout: 5000 },
    );
    expect(
      await screen.findByText(
        /全部 12 个迁移脚本校验通过/,
        {},
        { timeout: 5000 },
      ),
    ).toBeTruthy();

    await api.taskDelete(task.id);
    disconnectTasks();
  }, 15_000);
});

describe("Unified Action Inbox (WP-115)", () => {
  const sampleWorkspaces: Workspace[] = [
    {
      id: "ws-braid",
      name: "Braid",
      path: "/proj/braid",
      isGit: true,
      defaultProvider: "agy",
      pinned: false,
      archived: false,
      createdAt: 1_000,
    },
    {
      id: "ws-api",
      name: "erow-api",
      path: "/proj/erow-api",
      isGit: true,
      defaultProvider: "codex",
      pinned: false,
      archived: false,
      createdAt: 2_000,
    },
  ];

  function makeInboxTask(overrides: Partial<Task> & { id: string }): Task {
    const now = Date.now();
    return {
      workspaceId: "ws-braid",
      title: `任务 ${overrides.id}`,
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
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: now - 600_000,
      updatedAt: now - 60_000,
      lastEventSeq: 5,
      ...overrides,
    };
  }

  function openRadixMenu(trigger: HTMLElement) {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  }

  function requireRowByKind(inbox: HTMLElement, kind: string): HTMLElement {
    const row = within(inbox)
      .getAllByRole("listitem")
      .find((candidate) => candidate.dataset.kind === kind);
    if (!row) {
      throw new Error(`Expected inbox row with data-kind="${kind}"`);
    }
    return row;
  }

  function seedFiveCategories() {
    const now = Date.now();
    useWorkspacesStore.setState({
      workspaces: sampleWorkspaces,
      activeWorkspaceId: "ws-braid",
    });

    const tApproval = makeInboxTask({
      id: "t-app",
      title: "数据库迁移检查",
      status: "awaitingApproval",
      updatedAt: now - 90_000,
    });
    const tQuestion = makeInboxTask({
      id: "t-q",
      title: "确认发布环境",
      provider: "codex",
      workspaceId: "ws-api",
      status: "running",
      updatedAt: now - 80_000,
    });
    const tFailed = makeInboxTask({
      id: "t-fail",
      title: "慢查询分析",
      provider: "codex",
      workspaceId: "ws-api",
      status: "failed",
      unread: false,
      updatedAt: now - 70_000,
      lastActivity: "psql exited with code 2",
      lastEventSeq: 6,
    });
    const tStalled = makeInboxTask({
      id: "t-stall",
      title: "重构虚拟列表",
      status: "running",
      updatedAt: now - DEFAULT_STALL_THRESHOLD_MS - 120_000,
      lastEventSeq: 8,
    });
    const tCompleted = makeInboxTask({
      id: "t-done",
      title: "补充 OTP 校验",
      status: "idle",
      unread: true,
      updatedAt: now - 30_000,
      diffStats: { files: 4, additions: 120, deletions: 18 },
      lastEventSeq: 9,
    });

    const stallTranscript = createTranscriptState("t-stall");
    stallTranscript.lastActivityText = "Running vitest src/list.test.ts";

    const doneTranscript = createTranscriptState("t-done");
    doneTranscript.lastActivityText = "All 18 OTP tests passed";
    doneTranscript.latestPlan = [
      { content: "Implement OTP", priority: "high", status: "completed" },
      { content: "Add tests", priority: "medium", status: "completed" },
    ];

    useTasksStore.setState({
      tasks: [tApproval, tQuestion, tFailed, tStalled, tCompleted],
      ready: true,
    });
    useTranscriptStore.setState({
      tasks: {
        "t-stall": stallTranscript,
        "t-done": doneTranscript,
      },
    });
    useApprovalsStore.setState({
      pending: [
        {
          taskId: "t-app",
          taskTitle: tApproval.title,
          provider: "agy",
          requestId: "r-app-1",
          title: "运行命令：pnpm db:check",
          detail: null,
          options: agyOptions,
          requestedAt: now - 95_000,
        },
      ],
      ready: true,
    });

    const question: PendingQuestion = {
      taskId: "t-q",
      taskTitle: tQuestion.title,
      provider: "codex",
      requestId: "q-1",
      itemId: "item-q",
      title: "选择目标发布环境",
      mode: "blockingRpc",
      questions: [
        {
          id: "env",
          header: "环境",
          prompt: "发布到哪个环境？",
          options: [
            {
              id: "staging",
              label: "预发",
              description: null,
              recommended: true,
            },
          ],
          allowOther: false,
          multiSelect: false,
          isSecret: false,
        },
      ],
      requestedAt: now - 85_000,
    };
    useQuestionsStore.setState({
      pending: [question],
      ready: true,
      submitting: {},
    });
  }

  test("renders all 5 prioritized categories with recent activity summaries, waiting durations, and filter capsules", () => {
    seedFiveCategories();

    render(
      <TooltipProvider>
        <ApprovalInbox />
      </TooltipProvider>,
    );

    const inbox = screen.getByRole("region", { name: "审批收件箱" });
    const rows = within(inbox).getAllByRole("listitem");
    expect(rows.map((row) => row.dataset.kind)).toEqual([
      "approval",
      "question",
      "failed",
      "stalled",
      "completed",
    ]);

    // Recent activity summary, completed metrics, and waiting durations are rendered.
    expect(
      within(inbox).getByText("Running vitest src/list.test.ts"),
    ).toBeTruthy();
    expect(within(inbox).getByText("psql exited with code 2")).toBeTruthy();
    expect(within(inbox).getByText("All 18 OTP tests passed")).toBeTruthy();
    expect(
      within(inbox).getByText(/改动 4 个文件（\+120 \/ −18）/),
    ).toBeTruthy();
    expect(within(inbox).getByText("计划进度 2/2")).toBeTruthy();
    expect(within(inbox).getAllByText(/已等待/).length).toBeGreaterThanOrEqual(
      5,
    );

    // Filter tabs work via click and ArrowRight/End/Home keyboard navigation.
    const actionTab = within(inbox).getByRole("tab", { name: /需介入/ });
    fireEvent.click(actionTab);
    expect(
      within(inbox)
        .getAllByRole("listitem")
        .map((r) => r.dataset.kind),
    ).toEqual(["approval", "question"]);

    fireEvent.keyDown(actionTab, { key: "ArrowRight" });
    expect(
      within(inbox)
        .getAllByRole("listitem")
        .map((r) => r.dataset.kind),
    ).toEqual(["failed", "stalled"]);

    const problemTab = within(inbox).getByRole("tab", { name: /失败与停滞/ });
    fireEvent.keyDown(problemTab, { key: "ArrowRight" });
    expect(
      within(inbox)
        .getAllByRole("listitem")
        .map((r) => r.dataset.kind),
    ).toEqual(["completed"]);

    const completedTab = within(inbox).getByRole("tab", { name: /已完成/ });
    fireEvent.keyDown(completedTab, { key: "Home" });
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(5);
  });

  test("supports snooze 15m/1h with snoozed tray wake-up, task/workspace muting, and mark read/unread", async () => {
    seedFiveCategories();
    vi.spyOn(api, "approvalListPending").mockResolvedValue(
      useApprovalsStore.getState().pending,
    );
    vi.spyOn(api, "questionListPending").mockResolvedValue(
      useQuestionsStore.getState().pending,
    );
    const updateSpy = vi
      .spyOn(api, "taskUpdate")
      .mockImplementation(async (id, patch) => {
        const existing = useTasksStore
          .getState()
          .tasks.find((task) => task.id === id);
        if (!existing) throw new Error(`Missing task ${id}`);
        return {
          ...existing,
          unread: patch.unread ?? existing.unread,
          updatedAt: Date.now(),
        };
      });

    render(
      <TooltipProvider>
        <ApprovalBadge />
        <ApprovalInbox autoFocus={false} />
      </TooltipProvider>,
    );

    const badge = screen.getByRole("button", { name: /2 条待审批或问卷/ });
    expect(badge.getAttribute("data-count")).toBe("2");
    expect(badge.getAttribute("data-blocking-count")).toBe("3");
    expect(badge.getAttribute("data-total-count")).toBe("5");

    const inbox = screen.getByRole("region", { name: "审批收件箱" });

    // 1. Snooze the first item (approval) for 15 minutes.
    const approvalRow = requireRowByKind(inbox, "approval");
    openRadixMenu(
      within(approvalRow).getByRole("button", { name: "稍后提醒" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "15 分钟后提醒" }),
    );

    await waitFor(() => expect(badge.getAttribute("data-count")).toBe("1"));
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(4);

    // Expand snoozed drawer and wake it back up immediately.
    const snoozedToggle = within(inbox).getByRole("button", {
      name: /稍后提醒（1）/,
    });
    fireEvent.click(snoozedToggle);
    fireEvent.click(within(inbox).getByRole("button", { name: "立即恢复" }));
    await waitFor(() => expect(badge.getAttribute("data-count")).toBe("2"));
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(5);

    // 2. Mute single task (t-app) via dropdown, verify badge drops & muted tab shows it, then unmute.
    const appRowForMute = requireRowByKind(inbox, "approval");
    openRadixMenu(
      within(appRowForMute).getByRole("button", { name: "静音与已读选项" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "静音此任务" }),
    );
    await waitFor(() => expect(badge.getAttribute("data-count")).toBe("1"));
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(4);

    fireEvent.click(within(inbox).getByRole("tab", { name: /已静音/ }));
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(1);
    expect(within(inbox).getByText("已静音任务")).toBeTruthy();
    fireEvent.click(within(inbox).getByRole("button", { name: "解除静音" }));
    await waitFor(() => expect(badge.getAttribute("data-count")).toBe("2"));
    fireEvent.click(within(inbox).getByRole("tab", { name: /全部/ }));
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(5);

    // 3. Mute workspace "erow-api" (contains question + failed) via dropdown.
    const questionRow = requireRowByKind(inbox, "question");
    openRadixMenu(
      within(questionRow).getByRole("button", { name: "静音与已读选项" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "静音项目「erow-api」" }),
    );

    // Badge drops to 1 (only t-app approval remains active), muted tab has 2 items.
    await waitFor(() => expect(badge.getAttribute("data-count")).toBe("1"));
    expect(badge.getAttribute("data-blocking-count")).toBe("1");
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(3);

    fireEvent.click(within(inbox).getByRole("tab", { name: /已静音/ }));
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(2);
    expect(within(inbox).getAllByText("已静音项目")).toHaveLength(2);

    // Unmute directly from muted tab restores both items.
    fireEvent.click(
      within(inbox).getAllByRole("button", { name: "解除静音" })[0],
    );
    await waitFor(() => expect(badge.getAttribute("data-count")).toBe("2"));
    fireEvent.click(within(inbox).getByRole("tab", { name: /全部/ }));
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(5);

    // 4. Mark failed task unread, then mark completed task read.
    const failedRow = requireRowByKind(inbox, "failed");
    fireEvent.click(
      within(failedRow).getByRole("button", { name: "标为未读" }),
    );
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith("t-fail", { unread: true }),
    );

    const completedRow = requireRowByKind(inbox, "completed");
    fireEvent.click(
      within(completedRow).getByRole("button", { name: "标记已读" }),
    );
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith("t-done", { unread: false }),
    );
    await waitFor(() =>
      expect(within(inbox).getAllByRole("listitem")).toHaveLength(4),
    );
  });

  test("jumps to next attention task via header button, Alt+Shift+N shortcut, and registered command", () => {
    seedFiveCategories();
    const onClose = vi.fn();

    render(
      <TooltipProvider>
        <ApprovalInbox onClose={onClose} />
      </TooltipProvider>,
    );

    // Mounted inbox registers attention.next command with Alt+Shift+N.
    const jumpCmd = getCommands().find((cmd) => cmd.id === "attention.next");
    expect(jumpCmd).toBeTruthy();
    expect(jumpCmd?.shortcut).toBe("Alt+Shift+N");

    const inbox = screen.getByRole("region", { name: "审批收件箱" });
    // Header button jumps to highest-priority task (approval: t-app) and closes inbox.
    fireEvent.click(
      within(inbox).getByRole("button", { name: "跳转到下一个待处理任务" }),
    );
    expect(useUiStore.getState().selectedTaskId).toBe("t-app");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Pressing Alt+Shift+N cycles to next priority task (question: t-q).
    fireEvent.keyDown(inbox, {
      key: "N",
      code: "KeyN",
      altKey: true,
      shiftKey: true,
    });
    expect(useUiStore.getState().selectedTaskId).toBe("t-q");

    // Running registered command directly cycles to failed (t-fail).
    jumpCmd?.run();
    expect(useUiStore.getState().selectedTaskId).toBe("t-fail");
  });

  test("keeps badge urgency distinct: completed unread does not dilute urgent blocking tone", () => {
    vi.spyOn(api, "approvalListPending").mockResolvedValue([]);
    vi.spyOn(api, "questionListPending").mockResolvedValue([]);
    useTasksStore.setState({
      tasks: [
        makeInboxTask({
          id: "t-done-only",
          status: "idle",
          unread: true,
        }),
      ],
      ready: true,
    });

    render(
      <TooltipProvider>
        <ApprovalBadge />
      </TooltipProvider>,
    );

    const badge = screen.getByRole("button", { name: /待审批/ });
    expect(badge.getAttribute("data-count")).toBe("0");
    expect(badge.getAttribute("data-blocking-count")).toBe("0");
    expect(badge.getAttribute("data-total-count")).toBe("1");
    expect(badge.getAttribute("data-tone")).toBe("attention");

    // Adding an unread failed task switches badge to urgent failed tone.
    act(() => {
      useTasksStore.setState((state) => ({
        tasks: [
          ...state.tasks,
          makeInboxTask({
            id: "t-fail-urgent",
            status: "failed",
            unread: true,
          }),
        ],
      }));
    });
    expect(badge.getAttribute("data-count")).toBe("0");
    expect(badge.getAttribute("data-blocking-count")).toBe("1");
    expect(badge.getAttribute("data-total-count")).toBe("2");
    expect(badge.getAttribute("data-tone")).toBe("failed");
  });
});
