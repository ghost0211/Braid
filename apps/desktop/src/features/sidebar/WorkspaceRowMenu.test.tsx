import type { ScheduledTask, Task, Workspace } from "@braid/protocol-ts";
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
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSchedulesStore } from "../../stores/schedules";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { Sidebar } from "./Sidebar";

function makeWorkspace(
  overrides: Partial<Workspace> & { id: string },
): Workspace {
  return {
    name: overrides.id,
    path: `D:\\proj\\${overrides.id}`,
    isGit: true,
    defaultProvider: "agy",
    pinned: false,
    archived: false,
    createdAt: 100,
    ...overrides,
  };
}

function makeTask(
  overrides: Partial<Task> & { id: string; workspaceId: string },
): Task {
  return {
    title: `任务 ${overrides.id}`,
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "medium",
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "D:\\proj\\alpha",
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 100,
    updatedAt: 200,
    lastEventSeq: 1,
    ...overrides,
  };
}

function projectToggle(workspaceId: string): HTMLButtonElement {
  const toggle = document.querySelector<HTMLButtonElement>(
    `.sidebar-project-row[data-workspace-id="${workspaceId}"] .sidebar-project-toggle`,
  );
  if (!toggle) throw new Error(`Missing project toggle for ${workspaceId}`);
  return toggle;
}

beforeEach(async () => {
  await useProvidersStore.getState().load();
  useSchedulesStore.setState(useSchedulesStore.getInitialState());
  useSshHostsStore.setState({ hosts: [] });
  useUiStore.setState(useUiStore.getInitialState());
  useTasksStore.setState(useTasksStore.getInitialState());
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSchedulesStore.setState(useSchedulesStore.getInitialState());
  useSshHostsStore.setState({ hosts: [] });
  useUiStore.setState(useUiStore.getInitialState());
  useTasksStore.setState(useTasksStore.getInitialState());
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
});

test("supports project row context menu & ... menu: pin sorting, edit rename/provider, local open, archive filter, and non-destructive remove confirmation", async () => {
  const alpha = makeWorkspace({
    id: "ws-alpha",
    name: "Alpha",
    createdAt: 100,
    defaultProvider: "agy",
  });
  const beta = makeWorkspace({
    id: "ws-beta",
    name: "Beta",
    createdAt: 200,
    defaultProvider: "codex",
  });
  const betaTask = makeTask({
    id: "task-beta-1",
    workspaceId: "ws-beta",
    title: "Beta 普通任务",
    status: "running",
  });
  useWorkspacesStore.setState({
    workspaces: [alpha, beta],
    activeWorkspaceId: "ws-alpha",
  });
  useTasksStore.setState({ tasks: [betaTask], ready: true });

  const updateSpy = vi
    .spyOn(api, "workspaceUpdate")
    .mockImplementation(async (workspaceId, patch) => {
      const current = useWorkspacesStore
        .getState()
        .workspaces.find((ws) => ws.id === workspaceId);
      if (!current) throw new Error(`Missing workspace ${workspaceId}`);
      return {
        ...current,
        name:
          patch.name !== undefined && patch.name !== null
            ? patch.name
            : current.name,
        defaultProvider:
          "defaultProvider" in patch && patch.defaultProvider !== undefined
            ? patch.defaultProvider
            : current.defaultProvider,
        defaultModel:
          "defaultModel" in patch && patch.defaultModel !== undefined
            ? patch.defaultModel
            : current.defaultModel,
        defaultEffort:
          "defaultEffort" in patch && patch.defaultEffort !== undefined
            ? patch.defaultEffort
            : current.defaultEffort,
        defaultApprovalPolicy:
          "defaultApprovalPolicy" in patch &&
          patch.defaultApprovalPolicy !== undefined
            ? patch.defaultApprovalPolicy
            : current.defaultApprovalPolicy,
        defaultUseWorktree:
          "defaultUseWorktree" in patch &&
          patch.defaultUseWorktree !== undefined
            ? patch.defaultUseWorktree
            : current.defaultUseWorktree,
        pinned:
          typeof patch.pinned === "boolean" ? patch.pinned : current.pinned,
        archived:
          typeof patch.archived === "boolean"
            ? patch.archived
            : current.archived,
      };
    });
  const openExternalSpy = vi
    .spyOn(api, "workspaceOpenExternal")
    .mockResolvedValue(undefined);
  const removeSpy = vi
    .spyOn(api, "workspaceRemove")
    .mockResolvedValue(undefined);

  render(
    <TooltipProvider>
      <Sidebar />
      <ToastViewport />
    </TooltipProvider>,
  );

  // 1. Right-click Beta -> Pin project -> Beta moves before Alpha and shows pin mark
  fireEvent.contextMenu(projectToggle("ws-beta"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "置顶项目" }));
  await waitFor(() =>
    expect(updateSpy).toHaveBeenCalledWith("ws-beta", { pinned: true }),
  );
  const projectNamesAfterPin = Array.from(
    document.querySelectorAll(".sidebar-project-name"),
  ).map((node) => node.textContent);
  expect(projectNamesAfterPin).toEqual(["Beta", "Alpha"]);
  expect(screen.getByRole("img", { name: "已置顶" })).toBeTruthy();

  // 2. Open hover `...` DropdownMenu on Beta -> open in explorer / editor / terminal
  const moreBtn = screen.getByRole("button", { name: "Beta 更多操作" });
  fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
  fireEvent.click(moreBtn);
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "在资源管理器中打开" }),
  );
  expect(openExternalSpy).toHaveBeenCalledWith("ws-beta", "explorer");

  fireEvent.contextMenu(projectToggle("ws-beta"));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "在外部编辑器中打开" }),
  );
  expect(openExternalSpy).toHaveBeenCalledWith("ws-beta", "editor");

  fireEvent.contextMenu(projectToggle("ws-beta"));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "在终端中打开" }),
  );
  expect(openExternalSpy).toHaveBeenCalledWith("ws-beta", "terminal");

  // 3. Edit project dialog: rename & clear default provider
  fireEvent.contextMenu(projectToggle("ws-beta"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "编辑项目…" }));
  const editDialog = await screen.findByRole("dialog", { name: "编辑项目" });
  fireEvent.change(within(editDialog).getByLabelText("项目名称"), {
    target: { value: "  Beta 核心  " },
  });
  fireEvent.change(within(editDialog).getByLabelText("默认 Provider"), {
    target: { value: "" },
  });
  fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(updateSpy).toHaveBeenCalledWith("ws-beta", {
      name: "Beta 核心",
      defaultProvider: null,
      defaultModel: null,
      defaultEffort: null,
      defaultApprovalPolicy: null,
      defaultUseWorktree: null,
    }),
  );
  expect(screen.getByText("Beta 核心")).toBeTruthy();

  // 4. Archive project -> hides project and its normal tasks until "显示归档" is enabled
  fireEvent.contextMenu(projectToggle("ws-beta"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "归档项目" }));
  await waitFor(() =>
    expect(updateSpy).toHaveBeenCalledWith("ws-beta", { archived: true }),
  );
  expect(screen.queryByText("Beta 核心")).toBeNull();
  expect(screen.queryByText("Beta 普通任务")).toBeNull();

  // Enable "显示归档" -> archived project reappears with archived marker and can be unarchived
  act(() => useUiStore.getState().setSidebarFilters({ showArchived: true }));
  expect(screen.getByText("Beta 核心")).toBeTruthy();
  expect(screen.getByText("已归档")).toBeTruthy();
  expect(screen.getByText("Beta 普通任务")).toBeTruthy();

  fireEvent.contextMenu(projectToggle("ws-beta"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "取消归档" }));
  await waitFor(() =>
    expect(updateSpy).toHaveBeenCalledWith("ws-beta", { archived: false }),
  );
  act(() => useUiStore.getState().setSidebarFilters({ showArchived: false }));
  expect(screen.getByText("Beta 核心")).toBeTruthy();

  // 5. Remove project -> confirmation clearly states disk files won't be deleted & warns on running task
  fireEvent.contextMenu(projectToggle("ws-beta"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "移除项目" }));
  const removeDialog = await screen.findByRole("dialog", { name: "移除项目" });
  expect(removeDialog.textContent).toContain("不会删除硬盘上的代码文件");
  expect(removeDialog.textContent).toContain("当前有 1 个运行中任务");
  expect(useWorkspacesStore.getState().workspaces).toHaveLength(2);

  fireEvent.click(
    within(removeDialog).getByRole("button", { name: "移除项目" }),
  );
  await waitFor(() => expect(removeSpy).toHaveBeenCalledWith("ws-beta"));
  expect(useWorkspacesStore.getState().workspaces.map((ws) => ws.id)).toEqual([
    "ws-alpha",
  ]);
  expect(useTasksStore.getState().tasks).toHaveLength(0);
}, 20_000);

test("replaces local open actions with copy remote path on SSH workspaces", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  useSshHostsStore.setState({
    hosts: [
      {
        id: "gpu-box",
        name: "GPU Server",
        host: "gpu-box",
        port: null,
        user: null,
        identityFile: null,
        extraSshArgs: [],
        defaultRemoteRoot: "/home/dev",
        agyCommand: null,
        codexCommand: null,
        enabled: true,
      },
    ],
  });
  const remoteWs = makeWorkspace({
    id: "ws-remote",
    name: "remote-repo",
    path: "/home/dev/projects/remote-repo",
    sshHostId: "gpu-box",
    defaultProvider: null,
  });
  useWorkspacesStore.setState({
    workspaces: [remoteWs],
    activeWorkspaceId: "ws-remote",
  });

  render(
    <TooltipProvider>
      <Sidebar />
      <ToastViewport />
    </TooltipProvider>,
  );

  expect(screen.getByRole("img", { name: "SSH · GPU Server" })).toBeTruthy();
  fireEvent.contextMenu(projectToggle("ws-remote"));
  expect(
    screen.queryByRole("menuitem", { name: "在资源管理器中打开" }),
  ).toBeNull();
  expect(
    screen.queryByRole("menuitem", { name: "在外部编辑器中打开" }),
  ).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "在终端中打开" })).toBeNull();

  fireEvent.click(
    await screen.findByRole("menuitem", { name: "复制远端路径" }),
  );
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("/home/dev/projects/remote-repo"),
  );
}, 10_000);

test("edits project-level defaults (model, effort, approvalPolicy, useWorktree) and hides worktree for non-Git", async () => {
  const gitWs = makeWorkspace({
    id: "ws-git-defaults",
    name: "Git 项目",
    isGit: true,
    defaultProvider: "agy",
  });
  const nonGitWs = makeWorkspace({
    id: "ws-nongit",
    name: "普通目录",
    isGit: false,
    defaultProvider: null,
  });
  useWorkspacesStore.setState({
    workspaces: [gitWs, nonGitWs],
    activeWorkspaceId: gitWs.id,
  });

  const updateSpy = vi
    .spyOn(api, "workspaceUpdate")
    .mockImplementation(async (workspaceId, patch) => {
      const current = useWorkspacesStore
        .getState()
        .workspaces.find((ws) => ws.id === workspaceId);
      if (!current) throw new Error(`Missing workspace ${workspaceId}`);
      return {
        ...current,
        name: patch.name ?? current.name,
        defaultProvider:
          "defaultProvider" in patch && patch.defaultProvider !== undefined
            ? patch.defaultProvider
            : current.defaultProvider,
        defaultModel:
          "defaultModel" in patch && patch.defaultModel !== undefined
            ? patch.defaultModel
            : current.defaultModel,
        defaultEffort:
          "defaultEffort" in patch && patch.defaultEffort !== undefined
            ? patch.defaultEffort
            : current.defaultEffort,
        defaultApprovalPolicy:
          "defaultApprovalPolicy" in patch &&
          patch.defaultApprovalPolicy !== undefined
            ? patch.defaultApprovalPolicy
            : current.defaultApprovalPolicy,
        defaultUseWorktree:
          "defaultUseWorktree" in patch &&
          patch.defaultUseWorktree !== undefined
            ? patch.defaultUseWorktree
            : current.defaultUseWorktree,
      };
    });

  render(
    <TooltipProvider>
      <Sidebar />
      <ToastViewport />
    </TooltipProvider>,
  );

  // 1. Git project: select provider -> model -> effort -> approvalPolicy -> worktree -> save.
  fireEvent.contextMenu(projectToggle("ws-git-defaults"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "编辑项目…" }));
  const editDialog = await screen.findByRole("dialog", { name: "编辑项目" });

  fireEvent.change(within(editDialog).getByLabelText("默认 Provider"), {
    target: { value: "codex" },
  });
  await waitFor(() =>
    expect(
      within(editDialog).getByRole("option", { name: "GPT-5.3 Codex" }),
    ).toBeTruthy(),
  );
  fireEvent.change(within(editDialog).getByLabelText("默认模型"), {
    target: { value: "gpt-5.3-codex" },
  });
  fireEvent.change(within(editDialog).getByLabelText("默认思考档位"), {
    target: { value: "xHigh" },
  });
  fireEvent.change(within(editDialog).getByLabelText("默认审批策略"), {
    target: { value: "autoEdit" },
  });
  fireEvent.change(within(editDialog).getByLabelText("默认使用独立 Worktree"), {
    target: { value: "true" },
  });
  fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));

  await waitFor(() =>
    expect(updateSpy).toHaveBeenCalledWith("ws-git-defaults", {
      name: "Git 项目",
      defaultProvider: "codex",
      defaultModel: "gpt-5.3-codex",
      defaultEffort: "xHigh",
      defaultApprovalPolicy: "autoEdit",
      defaultUseWorktree: true,
    }),
  );

  // 2. Non-Git project hides the worktree preference field.
  fireEvent.contextMenu(projectToggle("ws-nongit"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "编辑项目…" }));
  const nonGitDialog = await screen.findByRole("dialog", { name: "编辑项目" });
  expect(
    within(nonGitDialog).queryByLabelText("默认使用独立 Worktree"),
  ).toBeNull();
}, 15_000);

function makeSchedule(
  overrides: Partial<ScheduledTask> & { id: string },
): ScheduledTask {
  return {
    title: `定时任务 ${overrides.id}`,
    prompt: "检查项目状态",
    workspaceId: null,
    provider: "agy",
    model: null,
    effort: null,
    approvalPolicy: "ask",
    repeatKind: "daily",
    timeOfDay: "09:00",
    daysOfWeek: [],
    intervalMinutes: null,
    runAt: null,
    timezoneOffsetMinutes: 480,
    enabled: true,
    notifyMode: "important",
    newChatEachRun: false,
    lastTaskId: null,
    lastRunAt: null,
    lastRunStatus: null,
    nextRunAt: 500,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

test("switches project folder icon to clock variants only when the project has enabled scheduled tasks", () => {
  const scheduledWs = makeWorkspace({ id: "ws-scheduled", name: "定时项目" });
  const pausedWs = makeWorkspace({ id: "ws-paused", name: "暂停项目" });
  const plainWs = makeWorkspace({ id: "ws-plain", name: "普通项目" });

  useWorkspacesStore.setState({
    workspaces: [scheduledWs, pausedWs, plainWs],
    activeWorkspaceId: "ws-scheduled",
  });
  useSchedulesStore.setState({
    ready: true,
    schedules: [
      makeSchedule({
        id: "sched-1",
        workspaceId: "ws-scheduled",
        enabled: true,
      }),
      makeSchedule({
        id: "sched-2",
        workspaceId: "ws-scheduled",
        enabled: true,
      }),
      makeSchedule({
        id: "sched-3",
        workspaceId: "ws-paused",
        enabled: false,
      }),
    ],
  });

  render(
    <TooltipProvider>
      <Sidebar />
      <ToastViewport />
    </TooltipProvider>,
  );

  const iconKind = (workspaceId: string) =>
    projectToggle(workspaceId)
      .querySelector("svg[data-folder-icon]")
      ?.getAttribute("data-folder-icon");

  // Expanded by default: active scheduled project uses FolderOpenClock; paused-only & plain use FolderOpen.
  expect(iconKind("ws-scheduled")).toBe("open-clock");
  expect(projectToggle("ws-scheduled").title).toContain(
    "含 2 个启用中的定时任务",
  );
  expect(iconKind("ws-paused")).toBe("open");
  expect(projectToggle("ws-paused").title).toBe(pausedWs.path);
  expect(iconKind("ws-plain")).toBe("open");

  // Collapsing switches scheduled project to FolderClock and plain project to Folder.
  fireEvent.click(projectToggle("ws-scheduled"));
  fireEvent.click(projectToggle("ws-plain"));
  expect(iconKind("ws-scheduled")).toBe("clock");
  expect(iconKind("ws-plain")).toBe("closed");

  // Pausing all schedules on the scheduled project reverts it to normal Folder immediately.
  act(() => {
    useSchedulesStore.setState({
      schedules: useSchedulesStore
        .getState()
        .schedules.map((item) => ({ ...item, enabled: false })),
    });
  });
  expect(iconKind("ws-scheduled")).toBe("closed");
  expect(projectToggle("ws-scheduled").title).toBe(scheduledWs.path);
});

test("highlights projects with running sessions even when collapsed and clears effect once sessions complete", () => {
  const activeWs = makeWorkspace({ id: "ws-active", name: "运行中项目" });
  const idleWs = makeWorkspace({ id: "ws-idle", name: "空闲项目" });

  useWorkspacesStore.setState({
    workspaces: [activeWs, idleWs],
    activeWorkspaceId: "ws-active",
  });
  useTasksStore.setState({
    tasks: [
      makeTask({
        id: "task-run-1",
        workspaceId: "ws-active",
        status: "running",
      }),
      makeTask({
        id: "task-run-2",
        workspaceId: "ws-active",
        status: "starting",
      }),
      makeTask({
        id: "task-done-1",
        workspaceId: "ws-idle",
        status: "idle",
      }),
    ],
  });

  render(
    <TooltipProvider>
      <Sidebar />
      <ToastViewport />
    </TooltipProvider>,
  );

  // Collapse the active project -> running effect and count badge stay clearly visible!
  fireEvent.click(projectToggle("ws-active"));
  expect(projectToggle("ws-active").getAttribute("aria-expanded")).toBe(
    "false",
  );

  const activeRow = document.querySelector<HTMLElement>(
    '.sidebar-project-row[data-workspace-id="ws-active"]',
  );
  const idleRow = document.querySelector<HTMLElement>(
    '.sidebar-project-row[data-workspace-id="ws-idle"]',
  );
  expect(activeRow?.dataset.running).toBe("true");
  expect(activeRow?.dataset.runningCount).toBe("2");
  expect(idleRow?.dataset.running).toBeUndefined();

  const runningBadge = screen.getByTestId("project-running-ws-active");
  expect(runningBadge.textContent).toContain("2");
  expect(projectToggle("ws-active").title).toContain("2 个会话正在运行");

  // Completing all running sessions removes the running highlight immediately.
  act(() => {
    useTasksStore.setState({
      tasks: useTasksStore
        .getState()
        .tasks.map((task) => ({ ...task, status: "idle" })),
    });
  });
  expect(activeRow?.dataset.running).toBeUndefined();
  expect(screen.queryByTestId("project-running-ws-active")).toBeNull();
});

test("edits project primary + additional directories (local add/dedupe/remove, running notice, and SSH remote picker)", async () => {
  const localWs = makeWorkspace({
    id: "ws-multi-local",
    name: "浦东数据稽核",
    path: "D:\\proj\\浦东数据稽核",
    additionalPaths: ["D:\\shared\\existing-docs"],
  });
  const runningTask = makeTask({
    id: "task-multi-run",
    workspaceId: localWs.id,
    status: "running",
  });
  useSshHostsStore.setState({
    hosts: [
      {
        id: "dev-box",
        name: "Dev Server",
        host: "dev-box",
        port: null,
        user: null,
        identityFile: null,
        extraSshArgs: [],
        defaultRemoteRoot: "/home/dev",
        agyCommand: null,
        codexCommand: null,
        enabled: true,
      },
    ],
  });
  const remoteWs = makeWorkspace({
    id: "ws-multi-remote",
    name: "remote-api",
    path: "/home/dev/remote-api",
    sshHostId: "dev-box",
    defaultProvider: null,
  });

  useWorkspacesStore.setState({
    workspaces: [localWs, remoteWs],
    activeWorkspaceId: localWs.id,
  });
  useTasksStore.setState({ tasks: [runningTask], ready: true });

  const updateSpy = vi
    .spyOn(api, "workspaceUpdate")
    .mockImplementation(async (workspaceId, patch) => {
      const current = useWorkspacesStore
        .getState()
        .workspaces.find((ws) => ws.id === workspaceId);
      if (!current) throw new Error(`Missing workspace ${workspaceId}`);
      return {
        ...current,
        name: patch.name ?? current.name,
        ...(patch.additionalPaths !== undefined &&
        patch.additionalPaths !== null
          ? { additionalPaths: patch.additionalPaths }
          : {}),
      };
    });
  const promptSpy = vi
    .spyOn(window, "prompt")
    .mockReturnValue(
      "D:\\proj\\浦东数据稽核, D:\\shared\\existing-docs, D:\\shared\\scripts",
    );
  const sshListSpy = vi.spyOn(api, "sshListDir").mockResolvedValue([
    { name: "remote-api", path: "/home/dev/remote-api", isDir: true },
    { name: "shared-proto", path: "/home/dev/shared-proto", isDir: true },
    { name: "common-docs", path: "/home/dev/common-docs", isDir: true },
  ]);

  render(
    <TooltipProvider>
      <Sidebar />
      <ToastViewport />
    </TooltipProvider>,
  );

  // Tooltip reflects existing additional directory count.
  expect(projectToggle(localWs.id).title).toContain("含 1 个附加目录");

  // 1. Open Edit Project for local workspace -> primary dir has badge and NO remove button;
  //    additional dir has remove button.
  fireEvent.contextMenu(projectToggle(localWs.id));
  fireEvent.click(await screen.findByRole("menuitem", { name: "编辑项目…" }));
  const editDialog = await screen.findByRole("dialog", { name: "编辑项目" });
  expect(within(editDialog).getByText("主目录")).toBeTruthy();
  expect(within(editDialog).getByText("D:\\proj\\浦东数据稽核")).toBeTruthy();
  expect(
    within(editDialog).getByText("D:\\shared\\existing-docs"),
  ).toBeTruthy();
  expect(
    within(editDialog).queryByRole("button", {
      name: /移除附加目录.*浦东数据稽核/,
    }),
  ).toBeNull();

  // Add local additional dirs: primary & duplicate are ignored; new dir is appended;
  // running-session notice appears automatically without interrupting active task.
  fireEvent.click(
    within(editDialog).getByRole("button", { name: "添加附加目录" }),
  );
  await waitFor(() => expect(promptSpy).toHaveBeenCalled());
  expect(within(editDialog).getByText("D:\\shared\\scripts")).toBeTruthy();
  expect(within(editDialog).getByRole("status").textContent).toContain(
    "当前有 1 个运行中的会话",
  );

  // Remove the previously attached additional dir and save.
  fireEvent.click(
    within(editDialog).getByRole("button", {
      name: "移除附加目录 D:\\shared\\existing-docs",
    }),
  );
  expect(
    within(editDialog).queryByText("D:\\shared\\existing-docs"),
  ).toBeNull();
  fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));

  await waitFor(() =>
    expect(updateSpy).toHaveBeenCalledWith(
      localWs.id,
      expect.objectContaining({
        additionalPaths: ["D:\\shared\\scripts"],
      }),
    ),
  );

  // 2. SSH remote workspace: Edit Project -> Add Additional Directory opens locked-host picker.
  fireEvent.contextMenu(projectToggle(remoteWs.id));
  fireEvent.click(await screen.findByRole("menuitem", { name: "编辑项目…" }));
  const remoteEdit = await screen.findByRole("dialog", { name: "编辑项目" });
  fireEvent.click(
    within(remoteEdit).getByRole("button", { name: "添加附加目录" }),
  );

  const remotePicker = await screen.findByRole("dialog", {
    name: "添加 SSH 远端附加目录",
  });
  fireEvent.click(
    within(remotePicker).getByRole("button", { name: "浏览目录" }),
  );
  await waitFor(() =>
    expect(sshListSpy).toHaveBeenCalledWith("dev-box", "/home/dev"),
  );

  // Primary dir is already marked attached & disabled; select two extra dirs and confirm.
  const primaryCheck = await within(remotePicker).findByRole("checkbox", {
    name: "勾选目录 remote-api",
  });
  expect((primaryCheck as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(
    within(remotePicker).getByRole("checkbox", {
      name: "勾选目录 shared-proto",
    }),
  );
  fireEvent.click(
    within(remotePicker).getByRole("checkbox", {
      name: "勾选目录 common-docs",
    }),
  );
  fireEvent.click(
    within(remotePicker).getByRole("button", { name: "添加 2 个目录" }),
  );

  await waitFor(() =>
    expect(within(remoteEdit).getByText("/home/dev/shared-proto")).toBeTruthy(),
  );
  expect(within(remoteEdit).getByText("/home/dev/common-docs")).toBeTruthy();

  fireEvent.click(within(remoteEdit).getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(updateSpy).toHaveBeenCalledWith(
      remoteWs.id,
      expect.objectContaining({
        additionalPaths: ["/home/dev/shared-proto", "/home/dev/common-docs"],
      }),
    ),
  );
}, 15_000);
