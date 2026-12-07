import type { Task } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { ConversationHeader } from "./ConversationHeader";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-header-wt",
    workspaceId: "ws-braid",
    title: "隔离分支任务",
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "medium",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\中文 仓库-12ab34cd\\fix-login",
    worktree: {
      path: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\中文 仓库-12ab34cd\\fix-login",
      branch: "braid/fix-login",
      baseBranch: "main",
      baseCommit: "98765432abcdef00",
    },
    providerSessionId: "sess-wt",
    diffStats: { files: 2, additions: 14, deletions: 3 },
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    lastEventSeq: 0,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useUiStore.setState({ rightPanelOpen: false, rightTab: "changes" });
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
});

describe("ConversationHeader minimalist WP-36 layout", () => {
  test("keeps the project and SSH prefix while renaming the conversation title", async () => {
    const task = makeTask();
    useTasksStore.getState().upsert(task);
    useWorkspacesStore.setState({
      workspaces: [
        {
          id: task.workspaceId,
          name: "远程研发项目",
          path: "/srv/braid",
          sshHostId: "test-host",
          defaultProvider: null,
          isGit: true,
          pinned: false,
          archived: false,
          createdAt: 1,
        },
      ],
    });
    const update = vi
      .spyOn(api, "taskUpdate")
      .mockResolvedValue({ ...task, title: "新会话标题" });
    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    const prefix = screen.getByText("远程研发项目").parentElement;
    expect(prefix?.textContent).toBe("远程研发项目/");
    expect(screen.getByRole("img", { name: "SSH 项目" })).toBeTruthy();
    fireEvent.doubleClick(screen.getByRole("heading", { name: task.title }));
    const input = screen.getByRole("textbox", { name: "任务标题" });
    expect(document.activeElement).toBe(input);
    expect(prefix?.isConnected).toBe(true);
    fireEvent.change(input, { target: { value: " 新会话标题 " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      await screen.findByRole("heading", { name: "新会话标题" }),
    ).toBeTruthy();
    expect(update).toHaveBeenCalledWith(task.id, { title: "新会话标题" });
    expect(prefix?.isConnected).toBe(true);
  });

  test("displays lightweight worktree branch popover and only 3 monochrome action icons", async () => {
    const task = makeTask();
    useTasksStore.getState().upsert(task);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    // No duplicate Provider/Model/Mode/FullAuto/Editor capsules in header.
    expect(screen.queryByRole("button", { name: "切换模型" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换模式" })).toBeNull();
    expect(screen.queryByRole("button", { name: "编辑器" })).toBeNull();
    expect(screen.queryByText("全自动")).toBeNull();

    // Right side has strictly 3 monochrome icon buttons for project tasks.
    expect(screen.getByRole("button", { name: "更多任务操作" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /切换右面板/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "全屏审阅" })).toBeTruthy();

    const trigger = screen.getByRole("button", {
      name: "Worktree 分支 braid/fix-login",
    });
    expect(trigger.getAttribute("data-worktree")).toBe("true");

    fireEvent.click(trigger);

    expect(await screen.findByText("独立 Git Worktree")).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.getByText("98765432")).toBeTruthy();
    expect(screen.getByText(task.worktree?.path ?? "")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "合并与管理" }));
    await waitFor(() => {
      expect(useUiStore.getState().rightTab).toBe("changes");
      expect(useUiStore.getState().rightPanelOpen).toBe(true);
    });
  });

  test("omits worktree link for normal project tasks and hides right panel / review icons for scratch tasks", () => {
    const normalTask = makeTask({
      id: "task-header-plain",
      cwd: "D:\\proj\\Braid",
      worktree: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
    });
    useTasksStore.getState().upsert(normalTask);

    const { rerender } = render(
      <TooltipProvider>
        <ConversationHeader taskId={normalTask.id} />
      </TooltipProvider>,
    );

    expect(screen.queryByRole("button", { name: /Worktree 分支/ })).toBeNull();
    expect(
      (
        screen.getByRole("button", {
          name: /全屏审阅/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    const scratchTask = makeTask({
      id: "task-header-scratch",
      workspaceId: SCRATCH_WORKSPACE_ID,
      title: "无项目自由聊",
      worktree: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
    });
    useTasksStore.getState().upsert(scratchTask);

    rerender(
      <TooltipProvider>
        <ConversationHeader taskId={scratchTask.id} />
      </TooltipProvider>,
    );

    expect(screen.getByRole("button", { name: "更多任务操作" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /切换右面板/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /全屏审阅/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Worktree 分支/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /当前分支/ })).toBeNull();
    expect(screen.queryByText("/", { exact: true })).toBeNull();
  });

  test("shows current Git branch badge and summary popover for non-worktree Git project tasks", async () => {
    const gitStatusSpy = vi.spyOn(api, "gitStatus").mockResolvedValue({
      branch: "feat/wp45-demo",
      ahead: 2,
      behind: 1,
      changed: 4,
      untracked: 1,
      isWorktree: false,
    });
    const plainTask = makeTask({
      id: "task-header-plain-git",
      cwd: "D:\\proj\\Braid",
      worktree: null,
      diffStats: { files: 1, additions: 5, deletions: 1 },
    });
    useTasksStore.getState().upsert(plainTask);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={plainTask.id} />
      </TooltipProvider>,
    );

    const trigger = await screen.findByRole("button", {
      name: "当前分支 feat/wp45-demo",
    });
    expect(trigger.textContent).toContain("feat/wp45-demo");
    expect(screen.queryByRole("button", { name: /Worktree 分支/ })).toBeNull();

    fireEvent.click(trigger);
    expect(await screen.findByText("当前 Git 分支")).toBeTruthy();
    expect(screen.getByText("领先 2 · 落后 1")).toBeTruthy();
    expect(screen.getByText("已修改 4 · 未跟踪 1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看改动" }));
    await waitFor(() => {
      expect(useUiStore.getState().rightTab).toBe("changes");
      expect(useUiStore.getState().rightPanelOpen).toBe(true);
    });

    gitStatusSpy.mockRestore();
  });
});
