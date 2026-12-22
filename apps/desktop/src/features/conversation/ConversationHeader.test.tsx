import type { SideQuestionResult, Task } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useQueueStore } from "../../stores/queue";
import { useTasksStore } from "../../stores/tasks";
import {
  createTranscriptState,
  reduce,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { Composer } from "../composer/Composer";
import { resetTerminalStore, useTerminalStore } from "../terminal/store";
import { ConversationHeader } from "./ConversationHeader";
import { parseBtwCommand, resetSideQuestionStore } from "./SideQuestion";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("../../components/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/ui")>();
  return { ...actual, toast: toastMock };
});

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
  toastMock.mockClear();
  resetTerminalStore();
  resetSideQuestionStore();
  useDraftsStore.setState({ drafts: {} });
  useQueueStore.setState({ queues: {}, direct: {} });
  useProvidersStore.setState(useProvidersStore.getInitialState());
  useTranscriptStore.setState({ tasks: {} });
  useUiStore.setState({
    rightPanelOpen: false,
    rightTab: "changes",
    selectedTaskId: null,
  });
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
});

function seedImportedTranscript(taskId: string) {
  const state = createTranscriptState(taskId);
  state.items = [
    {
      kind: "notice",
      id: "notice:1",
      seq: 1,
      firstSeq: 1,
      ts: 1_700_000_000_000,
      turnId: null,
      level: "info",
      message: "已从 agy 导入历史会话，可直接继续对话",
    },
  ];
  state.lastSeq = 1;
  useTranscriptStore.setState((store) => ({
    tasks: { ...store.tasks, [taskId]: state },
  }));
}

function silenceTranscriptLoads() {
  return vi.spyOn(api, "taskEvents").mockResolvedValue([]);
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

async function clickSyncSourceMenuItem() {
  fireEvent.pointerDown(screen.getByRole("button", { name: "更多任务操作" }), {
    button: 0,
    ctrlKey: false,
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: "同步源会话" }));
}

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

  test("omits worktree link for normal project tasks and keeps right panel toggle while hiding Git review icons for scratch tasks", () => {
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
    expect(screen.getByRole("button", { name: /切换右面板/ })).toBeTruthy();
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

describe("ConversationHeader automatic source sync", () => {
  test("checks an imported conversation once when it is opened", async () => {
    const task = makeTask({ id: "task-auto-visit" });
    useTasksStore.getState().upsert(task);
    seedImportedTranscript(task.id);
    silenceTranscriptLoads();
    const sync = vi.spyOn(api, "taskSyncExternal").mockResolvedValue(task);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    await waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    expect(sync).toHaveBeenCalledWith(task.id);
  });

  test("focus and visibility changes respect the 30 second cooldown", async () => {
    const task = makeTask({ id: "task-auto-cooldown" });
    useTasksStore.getState().upsert(task);
    seedImportedTranscript(task.id);
    silenceTranscriptLoads();
    setVisibility("visible");
    const sync = vi.spyOn(api, "taskSyncExternal").mockResolvedValue(task);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(1));

    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    expect(sync).toHaveBeenCalledTimes(1);
  });

  test("re-checks after the cooldown on focus and visible tab changes", async () => {
    const base = 1_800_000_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(base);
    const task = makeTask({ id: "task-auto-expired" });
    useTasksStore.getState().upsert(task);
    seedImportedTranscript(task.id);
    silenceTranscriptLoads();
    // Keep the imported notice in memory so the auto-sync effect stays active.
    vi.spyOn(useTranscriptStore.getState(), "resetTask").mockResolvedValue(
      undefined,
    );
    setVisibility("visible");
    const sync = vi
      .spyOn(api, "taskSyncExternal")
      .mockResolvedValue({ ...task, lastEventSeq: 42 });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(1));

    now.mockReturnValue(base + 30_001);
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        useTasksStore.getState().tasks.find((item) => item.id === task.id)
          ?.lastEventSeq,
      ).toBe(42),
    );

    now.mockReturnValue(base + 60_002);
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(3));

    setVisibility("hidden");
    now.mockReturnValue(base + 90_003);
    fireEvent(document, new Event("visibilitychange"));
    expect(sync).toHaveBeenCalledTimes(3);
  });

  test("does not auto sync a running task", async () => {
    const task = makeTask({ id: "task-auto-running", status: "running" });
    useTasksStore.getState().upsert(task);
    seedImportedTranscript(task.id);
    silenceTranscriptLoads();
    setVisibility("visible");
    const sync = vi.spyOn(api, "taskSyncExternal").mockResolvedValue(task);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(sync).not.toHaveBeenCalled());
  });

  test("does not auto sync a conversation that was not imported", async () => {
    const task = makeTask({ id: "task-auto-native" });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();
    setVisibility("visible");
    const sync = vi.spyOn(api, "taskSyncExternal").mockResolvedValue(task);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(sync).not.toHaveBeenCalled());
  });

  test("warns quietly when the automatic check fails", async () => {
    const task = makeTask({ id: "task-auto-failure" });
    useTasksStore.getState().upsert(task);
    seedImportedTranscript(task.id);
    silenceTranscriptLoads();
    vi.spyOn(api, "taskSyncExternal").mockRejectedValue(
      new Error("native down"),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("native down")),
    );
    expect(toastMock).not.toHaveBeenCalled();
  });
});

describe("ConversationHeader manual source sync", () => {
  test("reports newly appended turns", async () => {
    const task = makeTask({ id: "task-manual-new" });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();
    const reset = vi
      .spyOn(useTranscriptStore.getState(), "resetTask")
      .mockResolvedValue(undefined);
    vi.spyOn(api, "taskSyncExternal").mockResolvedValue({
      ...task,
      lastEventSeq: 12,
    });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    await clickSyncSourceMenuItem();

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith("已同步源会话的新轮次"),
    );
    expect(reset).toHaveBeenCalledWith(task.id);
    expect(
      useTasksStore.getState().tasks.find((item) => item.id === task.id)
        ?.lastEventSeq,
    ).toBe(12);
  });

  test("reloads the transcript when a tail refresh keeps the event count", async () => {
    const task = makeTask({ id: "task-manual-tail-refresh" });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();
    const reset = vi
      .spyOn(useTranscriptStore.getState(), "resetTask")
      .mockResolvedValue(undefined);
    // The refreshed tail replaced old events without growing the event count.
    vi.spyOn(api, "taskSyncExternal").mockResolvedValue({
      ...task,
      updatedAt: task.updatedAt + 1,
    });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    await clickSyncSourceMenuItem();

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith("已同步源会话的新轮次"),
    );
    expect(reset).toHaveBeenCalledWith(task.id);
  });

  test("reports an up-to-date source", async () => {
    const task = makeTask({ id: "task-manual-current" });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();
    const reset = vi
      .spyOn(useTranscriptStore.getState(), "resetTask")
      .mockResolvedValue(undefined);
    vi.spyOn(api, "taskSyncExternal").mockResolvedValue(task);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    await clickSyncSourceMenuItem();

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith("源会话当前已是最新"),
    );
    expect(reset).not.toHaveBeenCalled();
  });

  test("reports a sync failure", async () => {
    const task = makeTask({ id: "task-manual-error" });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();
    vi.spyOn(api, "taskSyncExternal").mockRejectedValue(new Error("broken"));

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );
    await clickSyncSourceMenuItem();

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith("同步源会话失败：broken", "error"),
    );
  });
});

describe("WP-131 universal /btw side question and Composer interception", () => {
  test("exposes the side question trigger for all non-archived providers and hides it when archived", () => {
    silenceTranscriptLoads();
    for (const provider of [
      "agy",
      "codex",
      "claude",
      "minimax",
      "opencode",
      "pi",
      "kimi",
      "acp:custom-bot",
    ] as const) {
      const task = makeTask({ id: `btw-all-${provider}`, provider });
      useTasksStore.getState().upsert(task);
      const { unmount } = render(
        <TooltipProvider>
          <ConversationHeader taskId={task.id} />
        </TooltipProvider>,
      );
      expect(screen.getByRole("button", { name: "旁路提问" })).toBeTruthy();
      unmount();
    }

    const archived = makeTask({
      id: "btw-archived-task",
      provider: "codex",
      archived: true,
    });
    useTasksStore.getState().upsert(archived);
    render(
      <TooltipProvider>
        <ConversationHeader taskId={archived.id} />
      </TooltipProvider>,
    );
    expect(screen.queryByRole("button", { name: "旁路提问" })).toBeNull();
  });

  test("renders native & isolated mode badges, Markdown, multi-item history, copy, clear, and error preservation", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const task = makeTask({
      id: "btw-test-main",
      provider: "minimax",
      model: "MiniMax-M1",
      status: "running",
    });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();
    const primary = vi.spyOn(api, "taskPrompt");
    const askV2 = vi
      .spyOn(api, "taskSideQuestionV2")
      .mockRejectedValueOnce({
        code: "internal",
        message: "No settled reply yet",
      })
      .mockResolvedValueOnce({
        answer: "原生回答：复用 `Pool` 连接。",
        mode: "native",
        provider: "minimax",
        model: "MiniMax-M1",
        durationMs: 145,
      })
      .mockResolvedValueOnce({
        answer: "**隔离回答**：查看 `src/auth.ts`。",
        mode: "isolated",
        provider: "codex",
        model: "gpt-5.3-codex",
        durationMs: 1250,
      });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "旁路提问" }));
    const question = await screen.findByRole("textbox", { name: "独立问题" });
    fireEvent.change(question, { target: { value: "  当前进度？  " } });

    // Error preserves draft text and displays localized message.
    fireEvent.click(screen.getByRole("button", { name: "单独提问" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "首次回复完成",
    );
    expect((question as HTMLTextAreaElement).value).toBe("  当前进度？  ");

    // 1st success: Native badge + Markdown inline code.
    fireEvent.click(screen.getByRole("button", { name: "单独提问" }));
    expect(await screen.findByText("原生旁路")).toBeTruthy();
    expect(screen.getByText("Pool")).toBeTruthy();
    expect(askV2).toHaveBeenLastCalledWith({
      taskId: task.id,
      question: "当前进度？",
      provider: null,
      model: null,
    });
    expect((question as HTMLTextAreaElement).value).toBe("");

    // 2nd success: Isolated badge + bold Markdown + 2/10 history counter.
    fireEvent.change(question, { target: { value: "auth 在哪定义的？" } });
    fireEvent.click(screen.getByRole("button", { name: "单独提问" }));
    expect(
      await screen.findByText("隔离只读（可能产生少量额外用量）"),
    ).toBeTruthy();
    expect(screen.getByText("隔离回答")).toBeTruthy();
    expect(screen.getByText("2/10")).toBeTruthy();
    expect(primary).not.toHaveBeenCalled();
    expect(useTranscriptStore.getState().tasks[task.id]?.items ?? []).toEqual(
      [],
    );

    // One-click copy copies the Markdown answer text.
    const copyButtons = screen.getAllByRole("button", { name: "复制回答" });
    fireEvent.click(copyButtons[0]);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "**隔离回答**：查看 `src/auth.ts`。",
      ),
    );
    expect(toastMock).toHaveBeenCalledWith("已复制回答");

    // Clear resets both history and draft.
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.queryByText("原生旁路")).toBeNull();
    expect(screen.queryByText("隔离回答")).toBeNull();
  });

  test("preserves an in-flight side question reply across switching tasks and returning", async () => {
    const claudeTask = makeTask({
      id: "btw-switch-claude",
      provider: "claude",
      status: "running",
    });
    const otherTask = makeTask({
      id: "btw-switch-other",
      provider: "agy",
      status: "idle",
    });
    useTasksStore.getState().upsert(claudeTask);
    useTasksStore.getState().upsert(otherTask);
    silenceTranscriptLoads();

    let resolveReply: (value: SideQuestionResult) => void = () => {};
    const pendingPromise = new Promise<SideQuestionResult>((resolve) => {
      resolveReply = resolve;
    });
    vi.spyOn(api, "taskSideQuestionV2").mockReturnValueOnce(pendingPromise);

    const { rerender } = render(
      <TooltipProvider>
        <ConversationHeader taskId={claudeTask.id} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "旁路提问" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "独立问题" }), {
      target: { value: "切换任务会丢吗？" },
    });
    fireEvent.click(screen.getByRole("button", { name: "单独提问" }));
    expect(
      await screen.findByRole("button", { name: "等待回答…" }),
    ).toBeDefined();

    // Switch away to another task while the side question is still pending.
    rerender(
      <TooltipProvider>
        <ConversationHeader taskId={otherTask.id} />
      </TooltipProvider>,
    );
    expect(screen.getByRole("button", { name: "旁路提问" })).toBeTruthy();

    // Resolve the reply while the user is viewing another task.
    resolveReply({
      answer: "切回后仍在的独立回答",
      mode: "isolated",
      provider: "claude",
      model: null,
      durationMs: 300,
    });
    await Promise.resolve();

    // Switch back to the Claude task: the reply is preserved in history.
    rerender(
      <TooltipProvider>
        <ConversationHeader taskId={claudeTask.id} />
      </TooltipProvider>,
    );
    expect(await screen.findByText("切回后仍在的独立回答")).toBeDefined();
  });

  test("allows hibernated/disconnected sessions to ask via isolated mode", async () => {
    const offlineTask = makeTask({
      id: "btw-offline-task",
      provider: "codex",
      status: "disconnected",
    });
    useTasksStore.getState().upsert(offlineTask);
    silenceTranscriptLoads();
    const askV2 = vi.spyOn(api, "taskSideQuestionV2").mockResolvedValueOnce({
      answer: "休眠会话已通过隔离只读临时会话回答。",
      mode: "isolated",
      provider: "codex",
      model: null,
      durationMs: 510,
    });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={offlineTask.id} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "旁路提问" }));
    expect(
      await screen.findByText(
        "当前会话已休眠或离线，将自动通过隔离只读临时会话回答。",
      ),
    ).toBeDefined();
    fireEvent.change(screen.getByRole("textbox", { name: "独立问题" }), {
      target: { value: "离线能问吗" },
    });
    const submitBtn = screen.getByRole("button", {
      name: "单独提问",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    expect(
      await screen.findByText("休眠会话已通过隔离只读临时会话回答。"),
    ).toBeTruthy();
    expect(askV2).toHaveBeenCalledWith({
      taskId: offlineTask.id,
      question: "离线能问吗",
      provider: null,
      model: null,
    });
  });

  test("Composer intercepts /btw <question> during a running turn without queueing or interrupting", async () => {
    expect(parseBtwCommand("/btw 为什么选这个方案")).toEqual({
      question: "为什么选这个方案",
    });
    expect(parseBtwCommand("/btw")).toEqual({ question: "" });
    expect(parseBtwCommand("/btwx foo")).toBeNull();

    const runningTask = makeTask({
      id: "btw-composer-running",
      provider: "agy",
      status: "running",
    });
    useTasksStore.getState().upsert(runningTask);
    useUiStore.setState({ selectedTaskId: runningTask.id });
    useProvidersStore.setState({
      providers: [
        {
          id: "agy",
          displayName: "Antigravity",
          status: "ready",
          version: "1.0.0",
          executable: "agy",
          capabilities: {
            loadSession: true,
            setModel: true,
            setMode: true,
            images: true,
            slashCommands: true,
            plan: true,
            usage: true,
          },
          statusDetail: null,
        },
      ],
    });
    silenceTranscriptLoads();
    vi.spyOn(api, "providerCommands").mockResolvedValue([]);
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "taskSteeringTurn").mockResolvedValue(null);
    const promptSpy = vi.spyOn(api, "taskPrompt");
    const cancelSpy = vi.spyOn(api, "taskCancel");
    const askV2 = vi.spyOn(api, "taskSideQuestionV2").mockResolvedValueOnce({
      answer: "方案 A 锁粒度更小且无需迁移。",
      mode: "isolated",
      provider: "agy",
      model: "gemini-4-neon",
      durationMs: 360,
    });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={runningTask.id} />
        <Composer />
      </TooltipProvider>,
    );

    const composerInput = screen.getByRole("textbox", { name: "继续输入" });
    fireEvent.change(composerInput, {
      target: { value: "/btw 为什么选这个方案" },
    });
    fireEvent.keyDown(composerInput, { key: "Enter" });

    // Popover opens automatically and renders the isolated answer.
    expect(
      await screen.findByText("方案 A 锁粒度更小且无需迁移。"),
    ).toBeTruthy();
    expect(screen.getByText("隔离只读（可能产生少量额外用量）")).toBeTruthy();
    expect(askV2).toHaveBeenCalledWith({
      taskId: runningTask.id,
      question: "为什么选这个方案",
      provider: null,
      model: null,
    });

    // Main turn was NEVER interrupted, NEVER prompted, and queue stayed completely empty!
    expect(promptSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(useQueueStore.getState().queues[runningTask.id]).toBeUndefined();
    expect((composerInput as HTMLTextAreaElement).value).toBe("");

    // Bare `/btw` opens the popover and focuses its textarea without calling IPC.
    fireEvent.change(composerInput, { target: { value: "/btw" } });
    fireEvent.keyDown(composerInput, { key: "Enter" });
    expect(askV2).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByRole("textbox", { name: "独立问题" }),
    ).toBeTruthy();
    expect(useQueueStore.getState().queues[runningTask.id]).toBeUndefined();
  });

  test("supports switching answer agent/model, enforces 10-item history cap, and purges state when task is deleted", async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const task = makeTask({
      id: "btw-switch-agent",
      workspaceId: "ws-local",
      provider: "agy",
      status: "idle",
    });
    useWorkspacesStore.setState({
      workspaces: [
        {
          id: "ws-local",
          name: "Local Repo",
          path: "D:\\proj\\local",
          sshHostId: null,
          defaultProvider: null,
          isGit: true,
          pinned: false,
          archived: false,
          createdAt: 1,
        },
      ],
    });
    useTasksStore.getState().upsert(task);
    useProvidersStore.setState({
      providers: [
        {
          id: "agy",
          displayName: "Antigravity",
          status: "ready",
          version: "1.0.0",
          executable: "agy",
          capabilities: {
            loadSession: true,
            setModel: true,
            setMode: true,
            images: true,
            slashCommands: true,
            plan: true,
            usage: true,
          },
          statusDetail: null,
        },
        {
          id: "codex",
          displayName: "Codex",
          status: "ready",
          version: "1.0.0",
          executable: "codex",
          capabilities: {
            loadSession: true,
            setModel: true,
            setMode: true,
            images: true,
            slashCommands: true,
            plan: true,
            usage: true,
          },
          statusDetail: null,
        },
        {
          id: "ssh:remote-a:codex",
          displayName: "Remote Codex",
          status: "ready",
          version: "1.0.0",
          executable: "codex",
          capabilities: {
            loadSession: true,
            setModel: true,
            setMode: true,
            images: false,
            slashCommands: true,
            plan: true,
            usage: false,
          },
          statusDetail: null,
        },
      ],
      modelsByProvider: {
        agy: [],
        codex: [
          {
            id: "gpt-5.3-codex",
            displayName: "GPT-5.3 Codex",
            efforts: [],
            isDefault: true,
          },
        ],
      },
    });
    silenceTranscriptLoads();

    let callNum = 0;
    const askV2 = vi
      .spyOn(api, "taskSideQuestionV2")
      .mockImplementation(async (input) => {
        callNum += 1;
        return {
          answer: `答复-${callNum}`,
          mode: "isolated",
          provider: input.provider ?? task.provider,
          model: input.model ?? null,
          durationMs: 210,
        };
      });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "旁路提问" }));

    // Provider selector offers same-host Codex and hides cross-host SSH Remote Codex.
    const providerSelect = await screen.findByRole("combobox", {
      name: "答疑 Agent",
    });
    fireEvent.keyDown(providerSelect, { key: "Enter" });
    expect(await screen.findByRole("option", { name: "Codex" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Remote Codex" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Codex" }));

    const modelSelect = await screen.findByRole("combobox", {
      name: "答疑模型",
    });
    fireEvent.keyDown(modelSelect, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("option", { name: "GPT-5.3 Codex" }),
    );

    const question = screen.getByRole("textbox", { name: "独立问题" });
    const askBtn = screen.getByRole("button", { name: "单独提问" });

    // Submit 11 questions to verify provider/model forwarding and 10-entry cap.
    for (let i = 1; i <= 11; i += 1) {
      fireEvent.change(question, { target: { value: `问题-${i}` } });
      fireEvent.click(askBtn);
      await screen.findByText(`答复-${i}`);
    }

    expect(askV2).toHaveBeenNthCalledWith(1, {
      taskId: task.id,
      question: "问题-1",
      provider: "codex",
      model: "gpt-5.3-codex",
    });
    expect(screen.getByText("10/10")).toBeTruthy();
    expect(screen.getByText("答复-11")).toBeTruthy();
    expect(screen.getByText("答复-2")).toBeTruthy();
    expect(screen.queryByText("答复-1")).toBeNull();

    // Deleting the task from useTasksStore automatically purges its side-question memory.
    act(() => {
      useTasksStore.setState({ tasks: [] });
    });
    expect(screen.queryByText("答复-11")).toBeNull();
  });
});

describe("WP-114 ConversationHeader native CLI resume menu and sync-back shortcut", () => {
  async function openHeaderMenu() {
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "更多任务操作" }),
      { button: 0, ctrlKey: false },
    );
  }

  test("continues in built-in/system terminal, copies command & session ID, and surfaces one-click sync back to Braid", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const task = makeTask({
      id: "task-header-cli-agy",
      provider: "agy",
      status: "idle",
      providerSessionId: "desktop:agy-uuid-77",
    });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();

    vi.spyOn(api, "taskCliResumeInfo").mockResolvedValue({
      supported: true,
      providerSessionId: "agy-uuid-77",
      commandLine: "agy --app-data-dir antigravity --resume agy-uuid-77",
      argv: ["agy", "--app-data-dir", "antigravity", "--resume", "agy-uuid-77"],
      cwd: task.cwd,
      isRemote: false,
      canSyncBack: true,
      unsupportedReason: null,
    });
    const detachSpy = vi.spyOn(api, "taskDetachForCli").mockResolvedValue({
      supported: true,
      providerSessionId: "agy-uuid-77",
      commandLine: "agy --app-data-dir antigravity --resume agy-uuid-77",
      argv: ["agy", "--app-data-dir", "antigravity", "--resume", "agy-uuid-77"],
      cwd: task.cwd,
      isRemote: false,
      canSyncBack: true,
      unsupportedReason: null,
    });
    const launchSpy = vi
      .spyOn(useTerminalStore.getState(), "launchCommandTab")
      .mockImplementation(async (taskId, _title, commandLine, opts) => {
        useTerminalStore.getState().markCliHandoff(taskId, {
          canSyncBack: Boolean(opts?.canSyncBack),
          commandLine,
          target: "builtin",
        });
        return "term-hdr-1";
      });
    const externalSpy = vi
      .spyOn(api, "taskOpenInExternalTerminal")
      .mockResolvedValue(undefined);
    const syncSpy = vi.spyOn(api, "taskSyncExternal").mockResolvedValue({
      ...task,
      lastEventSeq: 25,
    });
    const resetSpy = vi
      .spyOn(useTranscriptStore.getState(), "resetTask")
      .mockResolvedValue(undefined);

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    // Before detaching to native CLI, sync-back shortcut button is hidden.
    expect(
      screen.queryByRole("button", { name: "从原生 CLI 同步回 Braid" }),
    ).toBeNull();

    // 1. Copy native resume command.
    await openHeaderMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "复制原生恢复命令" }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "agy --app-data-dir antigravity --resume agy-uuid-77",
      ),
    );

    // 2. Copy session ID strips internal `desktop:` prefix cleanly.
    await openHeaderMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "复制会话 ID" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("agy-uuid-77"));

    // 3. Continue in built-in terminal detaches first, launches command tab, opens right panel, and reveals sync-back button.
    await openHeaderMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "在内置终端继续" }),
    );
    await waitFor(() => expect(detachSpy).toHaveBeenCalledWith(task.id));
    expect(launchSpy).toHaveBeenCalledWith(
      task.id,
      "agy CLI",
      "agy --app-data-dir antigravity --resume agy-uuid-77",
      { canSyncBack: true },
    );
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightTab).toBe("terminal");

    const syncBackBtn = await screen.findByRole("button", {
      name: "从原生 CLI 同步回 Braid",
    });
    fireEvent.click(syncBackBtn);
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith(task.id));
    expect(resetSpy).toHaveBeenCalledWith(task.id);
    expect(toastMock).toHaveBeenCalledWith("已同步源会话的新轮次");

    // 4. Continue in system terminal invokes taskOpenInExternalTerminal.
    await openHeaderMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "在系统终端继续" }),
    );
    await waitFor(() => expect(externalSpy).toHaveBeenCalledWith(task.id));
  });

  test("disables Copy Session ID and native CLI launch actions when task has no providerSessionId", async () => {
    const task = makeTask({
      id: "task-header-cli-nosid",
      provider: "codex",
      status: "idle",
      providerSessionId: null,
    });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();
    vi.spyOn(api, "taskCliResumeInfo").mockResolvedValue({
      supported: false,
      providerSessionId: null,
      commandLine: null,
      argv: [],
      cwd: task.cwd,
      isRemote: false,
      canSyncBack: false,
      unsupportedReason: "该会话尚未分配原生会话 ID",
    });

    render(
      <TooltipProvider>
        <ConversationHeader taskId={task.id} />
      </TooltipProvider>,
    );

    await openHeaderMenu();
    expect(
      (
        await screen.findByRole("menuitem", { name: "在内置终端继续" })
      ).getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen
        .getByRole("menuitem", { name: "在系统终端继续" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen
        .getByRole("menuitem", { name: "复制原生恢复命令" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen
        .getByRole("menuitem", { name: "复制会话 ID" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
  });

  test("WP-125 does not re-render ConversationHeader on streaming transcript deltas", () => {
    const task = makeTask({
      id: "task-header-no-stream-rerender",
      status: "running",
      mode: null,
    });
    useTasksStore.getState().upsert(task);
    silenceTranscriptLoads();

    let state = createTranscriptState(task.id);
    state = reduce(state, {
      taskId: task.id,
      seq: 1,
      ts: 1_000,
      turnId: null,
      event: {
        type: "sessionStarted",
        providerSessionId: "sess-stream",
        models: [],
        modes: [
          { id: "default", displayName: "Default", description: null },
          { id: "plan", displayName: "Plan", description: null },
        ],
        currentModel: null,
        currentMode: "default",
      },
    });
    state = reduce(state, {
      taskId: task.id,
      seq: 2,
      ts: 1_001,
      turnId: "t-1",
      event: {
        type: "turnStarted",
        turnId: "t-1",
        content: [{ text: { text: "hello" } }],
      },
    });
    useTranscriptStore.setState({
      tasks: { [task.id]: { ...state, ready: true } },
    });

    const onRender = vi.fn();
    render(
      <TooltipProvider>
        <Profiler id="header" onRender={onRender}>
          <ConversationHeader taskId={task.id} />
        </Profiler>
      </TooltipProvider>,
    );
    const rendersAfterMount = onRender.mock.calls.length;

    // Stream 20 messageDelta & reasoningDelta updates -> 0 additional renders.
    act(() => {
      for (let i = 0; i < 20; i += 1) {
        const current = useTranscriptStore.getState().tasks[task.id];
        const next = reduce(current, {
          taskId: task.id,
          seq: current.lastSeq + 1,
          ts: 2_000 + i,
          turnId: "t-1",
          event:
            i % 2 === 0
              ? { type: "messageDelta", itemId: "m-1", text: `chunk-${i} ` }
              : { type: "reasoningDelta", itemId: "r-1", text: `think-${i} ` },
        });
        useTranscriptStore.setState((store) => ({
          tasks: { ...store.tasks, [task.id]: { ...next, ready: true } },
        }));
      }
    });
    expect(onRender.mock.calls.length).toBe(rendersAfterMount);

    // Actual session mode change DOES trigger a re-render.
    act(() => {
      const current = useTranscriptStore.getState().tasks[task.id];
      const next = reduce(current, {
        taskId: task.id,
        seq: current.lastSeq + 1,
        ts: 3_000,
        turnId: "t-1",
        event: { type: "modeChanged", mode: "plan" },
      });
      useTranscriptStore.setState((store) => ({
        tasks: { ...store.tasks, [task.id]: { ...next, ready: true } },
      }));
    });
    expect(onRender.mock.calls.length).toBeGreaterThan(rendersAfterMount);
  });
});
