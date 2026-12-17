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
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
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
