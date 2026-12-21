import type { Task, Workspace } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { createMockApi } from "../../lib/ipc/mock";
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useTasksStore } from "../../stores/tasks";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  continueInBuiltinTerminal,
  continueInExternalTerminal,
} from "./cli-resume";
import { hasTerminalSession } from "./runtime";
import { resetTerminalStore, useTerminalStore } from "./store";
import { SSH_TERMINAL_UNSUPPORTED, TerminalPanel } from "./TerminalPanel";
import { createXterm, type XtermCallbacks, type XtermHandle } from "./xterm";

vi.mock("../../lib/ipc");
vi.mock("./xterm");

const handles: XtermHandle[] = [];
const callbacks: XtermCallbacks[] = [];
const seed = createSeedState();
let nextId = 0;

function seedTask(id: string): Task {
  const task = seed.tasks.find((item) => item.id === id);
  if (!task) throw new Error(`missing seed task ${id}`);
  return structuredClone(task);
}

function seedWorkspace(id: string): Workspace {
  const workspace = seed.workspaces.find((item) => item.id === id);
  if (!workspace) throw new Error(`missing seed workspace ${id}`);
  return structuredClone(workspace);
}

function renderPanel() {
  return render(
    <TooltipProvider>
      <TerminalPanel />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  nextId = 0;
  handles.length = 0;
  callbacks.length = 0;
  vi.clearAllMocks();

  vi.mocked(createXterm).mockImplementation((listener) => {
    callbacks.push(listener);
    const element = document.createElement("div");
    const handle: XtermHandle = {
      element,
      write: vi.fn(),
      clear: vi.fn(),
      fit: vi.fn(),
      focus: vi.fn(),
      applyTheme: vi.fn(),
      dispose: vi.fn(),
    };
    handles.push(handle);
    return handle;
  });

  vi.mocked(api.terminalOpen).mockImplementation(
    async (_taskId, _cols, _rows, onOutput) => {
      const id = `term-${++nextId}`;
      onOutput(`PS D:\\proj\\Braid> `);
      return id;
    },
  );
  vi.mocked(api.terminalWrite).mockResolvedValue(undefined);
  vi.mocked(api.terminalResize).mockResolvedValue(undefined);
  vi.mocked(api.terminalClose).mockResolvedValue(undefined);

  useTasksStore.setState({
    tasks: [seedTask("task-idle-unread"), seedTask("task-running")],
    ready: true,
  });
  useWorkspacesStore.setState({
    workspaces: [seedWorkspace("ws-braid"), seedWorkspace("ws-erow-api")],
    activeWorkspaceId: "ws-braid",
  });
  useUiStore.setState({
    selectedTaskId: "task-idle-unread",
    rightTab: "terminal",
  });
});

afterEach(() => {
  cleanup();
  resetTerminalStore();
  handles.length = 0;
  callbacks.length = 0;
  useUiStore.setState({ selectedTaskId: null });
  useTasksStore.setState({ tasks: [], ready: false });
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
});

test("creates multiple tabs, switches between them and closes via IPC", async () => {
  renderPanel();

  const first = await screen.findByRole("tab", { name: "终端 1" });
  expect(first.getAttribute("aria-selected")).toBe("true");
  expect(api.terminalOpen).toHaveBeenCalledWith(
    "task-idle-unread",
    80,
    24,
    expect.any(Function),
  );

  fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
  const second = await screen.findByRole("tab", { name: "终端 2" });
  await waitFor(() => expect(api.terminalOpen).toHaveBeenCalledTimes(2));
  expect(second.getAttribute("aria-selected")).toBe("true");

  fireEvent.click(first);
  await waitFor(() => expect(first.getAttribute("aria-selected")).toBe("true"));

  fireEvent.click(screen.getByRole("button", { name: "关闭当前终端" }));
  await waitFor(() =>
    expect(screen.queryByRole("tab", { name: "终端 1" })).toBeNull(),
  );
  expect(api.terminalClose).toHaveBeenCalledWith("term-1");
});

test("keeps shells and scrollback when switching tasks and remounting", async () => {
  const view = renderPanel();
  await screen.findByRole("tab", { name: "终端 1" });
  await waitFor(() => expect(hasTerminalSession("term-1")).toBe(true));

  act(() => useUiStore.setState({ selectedTaskId: "task-running" }));
  await waitFor(() => expect(api.terminalOpen).toHaveBeenCalledTimes(2));
  expect(hasTerminalSession("term-2")).toBe(true);

  act(() => useUiStore.setState({ selectedTaskId: "task-idle-unread" }));
  await waitFor(() =>
    expect(
      useTerminalStore.getState().byTask["task-idle-unread"]?.tabs,
    ).toHaveLength(1),
  );
  expect(api.terminalOpen).toHaveBeenCalledTimes(2);
  expect(hasTerminalSession("term-1")).toBe(true);

  view.unmount();
  renderPanel();
  await screen.findByRole("tab", { name: "终端 1" });
  expect(api.terminalOpen).toHaveBeenCalledTimes(2);
});

test("forwards input, resize and close through the IPC layer", async () => {
  renderPanel();
  await screen.findByRole("tab", { name: "终端 1" });

  const listener = callbacks[0];
  if (!listener) throw new Error("xterm callbacks were not registered");

  act(() => listener.onData("echo 你好\r"));
  expect(api.terminalWrite).toHaveBeenCalledWith("term-1", "echo 你好\r");

  act(() => listener.onResize(120, 40));
  expect(api.terminalResize).toHaveBeenCalledWith("term-1", 120, 40);

  fireEvent.click(screen.getByRole("button", { name: "关闭当前终端" }));
  await waitFor(() => expect(api.terminalClose).toHaveBeenCalledWith("term-1"));
  expect(handles[0]?.dispose).toHaveBeenCalled();
});

test("shows the SSH guardrail without opening a local PTY", async () => {
  const remote = seedWorkspace("ws-braid");
  useWorkspacesStore.setState({
    workspaces: [{ ...remote, sshHostId: "ssh-remote" }],
    activeWorkspaceId: remote.id,
  });

  renderPanel();

  expect(await screen.findByText(SSH_TERMINAL_UNSUPPORTED)).not.toBeNull();
  expect(api.terminalOpen).not.toHaveBeenCalled();
  expect(createXterm).not.toHaveBeenCalled();
});

test("closes a task's PTYs when it disappears from the task store", async () => {
  await useTerminalStore.getState().addTab("task-idle-unread");
  expect(api.terminalOpen).toHaveBeenCalledTimes(1);

  act(() =>
    useTasksStore.setState({
      tasks: useTasksStore
        .getState()
        .tasks.filter((task) => task.id !== "task-idle-unread"),
    }),
  );

  await waitFor(() => expect(api.terminalClose).toHaveBeenCalledWith("term-1"));
  expect(
    useTerminalStore.getState().byTask["task-idle-unread"],
  ).toBeUndefined();
});

test("renders a retry state when the shell cannot be opened", async () => {
  vi.mocked(api.terminalOpen).mockRejectedValueOnce({
    code: "not_implemented",
    message: SSH_TERMINAL_UNSUPPORTED,
  });

  renderPanel();

  expect(await screen.findByText("终端启动失败")).not.toBeNull();
  expect(screen.getByText(SSH_TERMINAL_UNSUPPORTED)).not.toBeNull();
  expect(screen.getByRole("button", { name: /重试/ })).not.toBeNull();
});

test("supports keyboard tab navigation (ArrowRight/ArrowLeft/Home/End) and wires aria-controls to tabpanel", async () => {
  renderPanel();

  const tab1 = await screen.findByRole("tab", { name: "终端 1" });
  fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
  const tab2 = await screen.findByRole("tab", { name: "终端 2" });
  fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
  const tab3 = await screen.findByRole("tab", { name: "终端 3" });

  const tabpanel = screen.getByRole("tabpanel");
  expect(tab1.getAttribute("aria-controls")).toBe(tabpanel.id);
  expect(tab2.getAttribute("aria-controls")).toBe(tabpanel.id);
  expect(tab3.getAttribute("aria-controls")).toBe(tabpanel.id);
  expect(tab3.getAttribute("aria-selected")).toBe("true");
  expect(tab3.tabIndex).toBe(0);
  expect(tab1.tabIndex).toBe(-1);
  expect(tabpanel.getAttribute("aria-labelledby")).toBe(tab3.id);

  // ArrowRight wraps from last tab to first tab and moves focus.
  tab3.focus();
  fireEvent.keyDown(tab3, { key: "ArrowRight" });
  expect(tab1.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(tab1);
  expect(tabpanel.getAttribute("aria-labelledby")).toBe(tab1.id);

  // ArrowLeft wraps back to last tab.
  fireEvent.keyDown(tab1, { key: "ArrowLeft" });
  expect(tab3.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(tab3);

  // Home jumps to first tab; End jumps to last tab.
  fireEvent.keyDown(tab3, { key: "Home" });
  expect(tab1.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(tab1);

  fireEvent.keyDown(tab1, { key: "End" });
  expect(tab3.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(tab3);
});

test("WP-114: launchCommandTab runs native CLI resume command, shows detached banner, and syncs back to Braid", async () => {
  const idleTask = {
    ...seedTask("task-idle-unread"),
    provider: "codex",
    providerSessionId: "codex-sess-42",
  };
  useTasksStore.setState({ tasks: [idleTask], ready: true });
  vi.mocked(api.taskSyncExternal).mockResolvedValue({
    ...idleTask,
    lastEventSeq: idleTask.lastEventSeq + 4,
    updatedAt: idleTask.updatedAt + 1000,
  });
  const resetSpy = vi
    .spyOn(useTranscriptStore.getState(), "resetTask")
    .mockResolvedValue(undefined);

  renderPanel();
  await screen.findByRole("tab", { name: "终端 1" });

  const termId = await act(async () =>
    useTerminalStore
      .getState()
      .launchCommandTab(
        idleTask.id,
        "Codex CLI",
        "codex resume codex-sess-42",
        {
          canSyncBack: true,
        },
      ),
  );
  expect(termId).toBe("term-2");
  expect(api.terminalWrite).toHaveBeenCalledWith(
    "term-2",
    "codex resume codex-sess-42\r",
  );

  const cliTab = await screen.findByRole("tab", { name: "Codex CLI" });
  expect(cliTab.getAttribute("aria-selected")).toBe("true");
  expect(
    screen.getByText("已切出到原生 CLI（Braid 活跃句柄已释放）"),
  ).toBeTruthy();

  const syncBtn = screen.getByRole("button", {
    name: "从原生 CLI 同步回 Braid",
  });
  fireEvent.click(syncBtn);
  await waitFor(() =>
    expect(api.taskSyncExternal).toHaveBeenCalledWith(idleTask.id),
  );
  expect(resetSpy).toHaveBeenCalledWith(idleTask.id);

  // Dismissing the banner clears the handoff prompt cleanly.
  fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
  expect(
    screen.queryByRole("button", { name: "从原生 CLI 同步回 Braid" }),
  ).toBeNull();
});

test("WP-114: continueInBuiltinTerminal detaches before opening PTY and aborts on CONFLICT", async () => {
  const idleTask = {
    ...seedTask("task-idle-unread"),
    provider: "claude",
    providerSessionId: "claude-sess-7",
  };
  useTasksStore.setState({ tasks: [idleTask], ready: true });
  useUiStore.setState({
    selectedTaskId: idleTask.id,
    rightPanelOpen: false,
    rightTab: "changes",
  });

  // 1. CONFLICT from taskDetachForCli must prevent PTY creation or command write.
  vi.mocked(api.taskDetachForCli).mockRejectedValueOnce({
    code: "conflict",
    message: "任务正在运行或等待审批，请先停止当前轮次后再切回原生 CLI。",
  });
  const blocked = await continueInBuiltinTerminal(idleTask);
  expect(blocked).toBe(false);
  expect(api.terminalOpen).not.toHaveBeenCalled();
  expect(api.terminalWrite).not.toHaveBeenCalled();
  expect(useUiStore.getState().rightPanelOpen).toBe(false);

  // 2. Successful detach opens right panel terminal tab and writes command in order.
  const order: string[] = [];
  vi.mocked(api.taskDetachForCli).mockImplementationOnce(async () => {
    order.push("detach");
    return {
      supported: true,
      providerSessionId: "claude-sess-7",
      commandLine: "claude --resume claude-sess-7",
      argv: ["claude", "--resume", "claude-sess-7"],
      cwd: idleTask.cwd,
      isRemote: false,
      canSyncBack: true,
      unsupportedReason: null,
    };
  });
  vi.mocked(api.terminalOpen).mockImplementationOnce(async () => {
    order.push("open");
    return "term-cli-1";
  });
  vi.mocked(api.terminalWrite).mockImplementationOnce(async () => {
    order.push("write");
  });

  const ok = await continueInBuiltinTerminal(idleTask);
  expect(ok).toBe(true);
  expect(order).toEqual(["detach", "open", "write"]);
  expect(api.terminalWrite).toHaveBeenCalledWith(
    "term-cli-1",
    "claude --resume claude-sess-7\r",
  );
  expect(useUiStore.getState().rightPanelOpen).toBe(true);
  expect(useUiStore.getState().rightTab).toBe("terminal");
  expect(
    useTerminalStore.getState().cliHandoffByTask[idleTask.id],
  ).toMatchObject({
    canSyncBack: true,
    target: "builtin",
  });

  // 3. External terminal launch records external handoff state for sync-back shortcut.
  vi.mocked(api.taskOpenInExternalTerminal).mockResolvedValueOnce(undefined);
  const extOk = await continueInExternalTerminal(idleTask);
  expect(extOk).toBe(true);
  expect(api.taskOpenInExternalTerminal).toHaveBeenCalledWith(idleTask.id);
  expect(
    useTerminalStore.getState().cliHandoffByTask[idleTask.id],
  ).toMatchObject({
    canSyncBack: true,
    target: "external",
  });
});

test("WP-114: mock IPC taskCliResumeInfo, taskDetachForCli and taskOpenInExternalTerminal enforce mutual exclusion", async () => {
  const mockApi = createMockApi({ speed: 100 });
  const tasks = await mockApi.taskList();
  const idleTask = tasks.find(
    (item) => item.status === "idle" && Boolean(item.providerSessionId),
  );
  const runningTask = tasks.find((item) => item.status === "running");
  if (!idleTask || !runningTask) {
    throw new Error("expected seed idle and running tasks");
  }

  const info = await mockApi.taskCliResumeInfo(idleTask.id);
  expect(info.supported).toBe(true);
  expect(info.commandLine).toBeTruthy();
  expect(info.argv.length).toBeGreaterThanOrEqual(2);
  expect(info.canSyncBack).toBe(true);

  await expect(mockApi.taskDetachForCli(runningTask.id)).rejects.toMatchObject({
    code: "conflict",
  });
  await expect(
    mockApi.taskOpenInExternalTerminal(runningTask.id),
  ).rejects.toMatchObject({
    code: "conflict",
  });

  const detached = await mockApi.taskDetachForCli(idleTask.id);
  expect(detached.supported).toBe(true);
  const refreshed = await mockApi.taskGet(idleTask.id);
  expect(refreshed.status).toBe("disconnected");

  await expect(
    mockApi.taskOpenInExternalTerminal(idleTask.id),
  ).resolves.toBeUndefined();
});
