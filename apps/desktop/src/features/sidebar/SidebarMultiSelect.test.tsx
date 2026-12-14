import type { Task, Workspace } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { loadLayoutPrefs } from "../../stores/layout-prefs";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { Sidebar } from "./Sidebar";
import { groupTasks, scratchGroupId } from "./task-groups";

const workspaces: Workspace[] = ["Alpha", "Beta", "Gamma"].map((name) => ({
  id: name,
  name,
  path: `D:/projects/${name}`,
  defaultProvider: null,
  isGit: false,
  pinned: false,
  archived: false,
  createdAt: 1,
}));
const tasks: Task[] = ["第一", "第二", "第三", "第四"].map((title, index) => ({
  id: `t${index + 1}`,
  workspaceId: index === 3 ? "Beta" : "Alpha",
  title,
  cwd: "D:/projects/Alpha",
  provider: "agy",
  model: null,
  mode: null,
  effort: null,
  approvalPolicy: "ask",
  status: index === 0 ? "running" : "idle",
  unread: false,
  worktree:
    index === 0
      ? {
          path: "D:/worktrees/alpha",
          branch: "braid/alpha",
          baseBranch: "main",
          baseCommit: "abc",
        }
      : null,
  providerSessionId: null,
  diffStats: { files: 0, additions: 0, deletions: 0 },
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 2,
  lastEventSeq: 0,
}));

function setup(initialTasks = tasks) {
  useWorkspacesStore.setState({ workspaces });
  useTasksStore.setState({ tasks: initialTasks });
  useUiStore.setState({
    selectedTaskId: "t1",
    view: "main",
    collapsedGroups: [],
  });
  useUiStore.getState().setSidebarFilters({ showArchived: true });
  const updateTask = vi
    .spyOn(api, "taskUpdate")
    .mockImplementation(async (id, patch) => {
      const task = useTasksStore
        .getState()
        .tasks.find((task) => task.id === id);
      if (!task) throw new Error("Missing task");
      return {
        ...task,
        title: patch.title ?? task.title,
        archived: patch.archived ?? task.archived,
      };
    });
  const updateWorkspace = vi
    .spyOn(api, "workspaceUpdate")
    .mockImplementation(async (id, patch) => {
      const workspace = useWorkspacesStore
        .getState()
        .workspaces.find((workspace) => workspace.id === id);
      if (!workspace) throw new Error("Missing project");
      return { ...workspace, archived: patch.archived ?? workspace.archived };
    });
  const removeTask = vi.spyOn(api, "taskDelete").mockResolvedValue(undefined);
  const removeWorkspace = vi
    .spyOn(api, "workspaceRemove")
    .mockResolvedValue(undefined);
  render(
    <TooltipProvider>
      <Sidebar />
      <ToastViewport />
    </TooltipProvider>,
  );
  return { updateTask, updateWorkspace, removeTask, removeWorkspace };
}

function row(name: string) {
  const button = screen
    .getByText(name, { selector: ".task-row-title, .sidebar-project-name" })
    .closest("button");
  if (!button) throw new Error(`${name} has no row control`);
  return button;
}
const batch = () => within(screen.getByRole("region", { name: "批量操作" }));
const select = (name: string, modifiers = { ctrlKey: true }) =>
  fireEvent.click(row(name), modifiers);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  useTasksStore.setState(useTasksStore.getInitialState());
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
  useUiStore.setState(useUiStore.getInitialState());
});

test("double-click rename selects text, saves on Enter and blur, cancels and rejects whitespace", async () => {
  const { updateTask } = setup();
  function edit(title: string, value: string) {
    fireEvent.doubleClick(row(title));
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "会话标题",
    });
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(title.length);
    fireEvent.change(input, { target: { value } });
    return input;
  }
  fireEvent.keyDown(edit("第一", " 新标题 "), { key: "Enter" });
  await screen.findByRole("button", { name: "新标题" });
  expect(updateTask).toHaveBeenCalledWith("t1", { title: "新标题" });
  fireEvent.keyDown(edit("新标题", "应取消"), { key: "Escape" });
  fireEvent.keyDown(edit("新标题", "   "), { key: "Enter" });
  expect(updateTask).toHaveBeenCalledTimes(1);
  fireEvent.blur(edit("新标题", "失焦保存"));
  await screen.findByRole("button", { name: "失焦保存" });
  expect(updateTask).toHaveBeenCalledWith("t1", { title: "失焦保存" });
});

test("selects a visible task range, opens the batch context menu, archives, restores and confirms deletion", async () => {
  const { updateTask, removeTask } = setup();
  select("第一");
  fireEvent.click(row("第三"), { shiftKey: true });
  expect(batch().getByText("已选 3 个会话")).toBeTruthy();
  expect(useUiStore.getState().selectedTaskId).toBe("t1");
  fireEvent.contextMenu(row("第二"));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "归档所选 3 个会话" }),
  );
  await waitFor(() => expect(updateTask).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(screen.queryByText("已选 3 个会话")).toBeNull());
  expect(
    useTasksStore.getState().tasks.filter((task) => task.archived),
  ).toHaveLength(3);

  select("第一");
  fireEvent.click(row("第三"), { shiftKey: true });
  fireEvent.click(batch().getByRole("button", { name: "取消归档" }));
  await waitFor(() =>
    expect(useTasksStore.getState().tasks.every((task) => !task.archived)).toBe(
      true,
    ),
  );

  select("第一");
  select("第二");
  fireEvent.click(batch().getByRole("button", { name: "删除" }));
  const dialog = within(
    await screen.findByRole("dialog", { name: "删除 2 个会话" }),
  );
  expect(dialog.getByText(/运行中或待审批的会话将一并终止/)).toBeTruthy();
  expect(removeTask).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "确认删除" }));
  await waitFor(() =>
    expect(useTasksStore.getState().tasks.map(({ id }) => id)).toEqual([
      "t3",
      "t4",
    ]),
  );
  expect(useUiStore.getState().view).toBe("newTask");
});

test("project selection replaces task selection, supports Cmd and Shift, and removes only after confirmation", async () => {
  const { updateWorkspace, removeWorkspace } = setup();
  select("第一");
  select("Alpha");
  fireEvent.click(row("Beta"), { metaKey: true });
  expect(batch().getByText("已选 2 个项目")).toBeTruthy();
  expect(row("Alpha").getAttribute("aria-expanded")).toBe("true");
  expect(row("第一").getAttribute("aria-pressed")).toBeNull();

  fireEvent.click(row("Gamma"), { shiftKey: true });
  expect(batch().getByText("已选 3 个项目")).toBeTruthy();
  fireEvent.click(batch().getByRole("button", { name: "归档" }));
  await waitFor(() =>
    expect(
      useWorkspacesStore.getState().workspaces.every((item) => item.archived),
    ).toBe(true),
  );
  expect(updateWorkspace).toHaveBeenCalledTimes(3);
  select("Alpha");
  fireEvent.click(row("Gamma"), { shiftKey: true });
  fireEvent.click(batch().getByRole("button", { name: "取消归档" }));
  await waitFor(() =>
    expect(
      useWorkspacesStore.getState().workspaces.every((item) => !item.archived),
    ).toBe(true),
  );

  select("Alpha");
  select("Beta");
  fireEvent.contextMenu(row("Alpha"));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "移除所选 2 个项目…" }),
  );
  const dialog = within(
    await screen.findByRole("dialog", { name: "移除 2 个项目" }),
  );
  expect(dialog.getByText(/硬盘上的项目目录及其文件会保留/)).toBeTruthy();
  expect(dialog.getByText(/独立 Git Worktree 将被清理/)).toBeTruthy();
  expect(removeWorkspace).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "确认移除" }));
  await waitFor(() =>
    expect(
      useWorkspacesStore.getState().workspaces.map(({ id }) => id),
    ).toEqual(["Gamma"]),
  );
  expect(useTasksStore.getState().tasks).toHaveLength(0);
});

test("ordinary click and Escape exit selection, and removed rows are dropped", () => {
  setup();
  select("第一");
  select("第二");
  fireEvent.click(row("第三"));
  expect(screen.queryByRole("region", { name: "批量操作" })).toBeNull();
  expect(useUiStore.getState().selectedTaskId).toBe("t3");
  select("第一");
  select("第二");
  act(() =>
    useTasksStore.setState({ tasks: tasks.filter(({ id }) => id !== "t2") }),
  );
  expect(batch().getByText("已选 1 个会话")).toBeTruthy();
  fireEvent.keyDown(row("第一"), { key: "Escape" });
  expect(screen.queryByRole("region", { name: "批量操作" })).toBeNull();
});

test("empty projects toggle their folder and show the appropriate empty state under filtering", () => {
  setup();
  act(() => {
    useUiStore.setState({ collapsedGroups: ["Gamma"] });
    useUiStore.getState().setSidebarFilters({ showArchived: false });
  });
  const project = within(screen.getByRole("region", { name: "Gamma" }));
  const toggle = project.getByRole("button", { name: "Gamma" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.querySelector("svg")?.classList.contains("lucide-folder")).toBe(
    true,
  );
  expect(project.queryByText("暂无聊天")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(
    toggle.querySelector("svg")?.classList.contains("lucide-folder-open"),
  ).toBe(true);
  expect(project.getByText("暂无聊天")).toBeTruthy();
  act(() => useUiStore.getState().setSidebarFilters({ query: "不存在的会话" }));
  expect(project.getByText("无匹配会话")).toBeTruthy();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(project.queryByText("无匹配会话")).toBeNull();
});

const scratchTasks = Array.from(
  { length: 7 },
  (_, index): Task => ({
    ...tasks[1],
    id: `scratch-${index + 1}`,
    workspaceId: SCRATCH_WORKSPACE_ID,
    title: `无项目 ${index + 1}`,
    updatedAt: 10 - index,
  }),
);

test("puts the scratch section after every project and shows all rows when there are at most five", () => {
  const all = [...tasks, ...scratchTasks.slice(0, 5).reverse()];
  setup(all);
  const section = screen.getByRole("region", { name: "无项目会话" });
  const lastProject = screen.getByRole("region", { name: "Gamma" });
  expect(
    lastProject.compareDocumentPosition(section) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    groupTasks(all, workspaces, useUiStore.getState().sidebarFilters).at(-1)
      ?.id,
  ).toBe(scratchGroupId);
  expect(
    [...section.querySelectorAll(".task-row-title")].map(
      (title) => title.textContent,
    ),
  ).toEqual(scratchTasks.slice(0, 5).map(({ title }) => title));
  expect(
    within(section).queryByRole("button", { name: /展开其余/ }),
  ).toBeNull();
  act(() => useTasksStore.setState({ tasks }));
  expect(screen.queryByRole("region", { name: "无项目会话" })).toBeNull();
});

test("limits scratch selection to visible rows and reveals an older selected task after collapse", async () => {
  const { updateTask } = setup([...tasks, ...scratchTasks]);
  const section = within(screen.getByRole("region", { name: "无项目会话" }));
  const heading = section.getByRole("button", { name: "无项目会话，7 个会话" });
  const expand = () =>
    section.getByRole("button", { name: "展开其余 2 个会话" });

  expect(section.queryByRole("button", { name: "无项目 6" })).toBeNull();
  fireEvent.click(expand());
  select("第四");
  fireEvent.click(row("无项目 7"), { shiftKey: true });
  expect(batch().getByText("已选 8 个会话")).toBeTruthy();

  fireEvent.click(section.getByRole("button", { name: "收起" }));
  expect(batch().getByText("已选 6 个会话")).toBeTruthy();
  expect(expand()).toBeTruthy();
  fireEvent.click(batch().getByRole("button", { name: "归档" }));
  await waitFor(() => expect(updateTask).toHaveBeenCalledTimes(6));
  expect(updateTask.mock.calls.map(([id]) => id)).not.toContain("scratch-6");
  expect(updateTask.mock.calls.map(([id]) => id)).not.toContain("scratch-7");
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "批量操作" })).toBeNull(),
  );

  select("无项目 1");
  fireEvent.click(heading);
  expect(heading.getAttribute("aria-expanded")).toBe("false");
  expect(loadLayoutPrefs().collapsedGroups).toContain(scratchGroupId);
  expect(section.queryByRole("button", { name: "无项目 1" })).toBeNull();
  expect(screen.queryByRole("region", { name: "批量操作" })).toBeNull();

  act(() => useUiStore.getState().selectTask("scratch-7"));
  expect(
    section
      .getByRole("button", { name: "无项目 7" })
      .getAttribute("aria-current"),
  ).toBe("true");
  expect(heading.getAttribute("aria-expanded")).toBe("true");
  expect(loadLayoutPrefs().collapsedGroups).not.toContain(scratchGroupId);
});

test("always displays agent badges on sidebar rows even in single-provider groups", () => {
  const pinnedTask: Task = {
    ...tasks[0],
    id: "pinned-1",
    title: "置顶任务",
    pinned: true,
    provider: "codex",
  };
  setup([pinnedTask, ...tasks, scratchTasks[0]]);
  expect(within(row("置顶任务")).getByText("Codex")).toBeTruthy();
  expect(within(row("第一")).getByText("agy")).toBeTruthy();
  expect(within(row("第四")).getByText("agy")).toBeTruthy();
  expect(within(row("无项目 1")).getByText("agy")).toBeTruthy();
});
