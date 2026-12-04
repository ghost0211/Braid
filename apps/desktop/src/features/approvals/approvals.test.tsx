import type { PermissionOption } from "@braid/protocol-ts";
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
import { useApprovalsStore } from "../../stores/approvals";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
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
      screen.getByRole("button", { name: "在右侧 Changes 面板查看" }),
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
    expect(within(inbox).getAllByRole("listitem")).toHaveLength(2);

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
