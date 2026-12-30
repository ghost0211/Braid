import type { Task, TaskEvent } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "../../App";
import { bindShortcuts } from "../../app/shortcuts";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProviderAuthStore } from "../../stores/provider-auth";
import { useProvidersStore } from "../../stores/providers";
import { useQueueStore } from "../../stores/queue";
import {
  MAX_PERSISTED_ITEM_BYTES,
  restoreQueues,
} from "../../stores/queue-storage";
import { useReviewCommentsStore } from "../../stores/review-comments";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  reduce,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { useProviderConfigsStore } from "../settings/provider-meta";
import * as attachments from "./attachments";
import { Composer } from "./Composer";
import { NewTaskView } from "./NewTaskView";
import { clearProviderModelsCache } from "./options";

const waitOptions = { timeout: 5_000 };

afterEach(() => {
  cleanup();
  localStorage.clear();
  useProviderConfigsStore.getState().resetAll();
  clearProviderModelsCache();
  useQueueStore.setState({ queues: {} });
  useDraftsStore.setState({ drafts: {} });
  useDraftsStore.persist.clearStorage();
  useReviewCommentsStore.setState({ byTask: {} });
  useReviewCommentsStore.persist.clearStorage();
});

function type(input: HTMLElement, value: string) {
  input.focus();
  fireEvent.change(input, {
    target: { value, selectionStart: value.length, selectionEnd: value.length },
  });
}

function enter(input: HTMLElement, modifiers = {}) {
  fireEvent.keyDown(input, { key: "Enter", ...modifiers });
}

function pasteImage(input: HTMLElement) {
  fireEvent.paste(input, {
    clipboardData: {
      files: [new File(["image"], "截图.png", { type: "image/png" })],
      getData: () => "",
    },
  });
}

async function selectedTask() {
  const id = useUiStore.getState().selectedTaskId;
  if (!id) throw new Error("Expected a selected task");
  return api.taskGet(id);
}

test("changes an existing conversation's policy and disables the selector during a turn", async () => {
  const task = await api.taskCreate({
    workspaceId: SCRATCH_WORKSPACE_ID,
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    useWorktree: false,
    title: "切换权限测试",
    initialPrompt: [],
  });
  useTasksStore.getState().upsert(task);
  useUiStore.getState().selectTask(task.id);
  render(<App />);

  const button = await screen.findByRole<HTMLButtonElement>("button", {
    name: "审批策略",
  });
  expect(button.textContent).toContain("帮我批准");
  fireEvent.keyDown(button, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "全自动" }));
  await waitFor(() => expect(button.textContent).toContain("全自动"));
  expect((await api.taskGet(task.id)).approvalPolicy).toBe("fullAuto");

  act(() => {
    const current = useTasksStore
      .getState()
      .tasks.find(({ id }) => id === task.id);
    if (!current) throw new Error("已选会话不存在");
    useTasksStore.getState().upsert({ ...current, status: "running" });
  });
  expect(button.disabled).toBe(true);
});

test("adds a path-only attachment to a free chat and submits it without message text", async () => {
  const prompt = vi
    .spyOn(window, "prompt")
    .mockReturnValue(String.raw`D:\共享资料\测试 报告.pdf`);
  try {
    useUiStore.getState().openNewTask(null);
    render(<App />);
    const add = await screen.findByRole("button", {
      name: "添加附件或引用文件",
    });
    fireEvent.keyDown(add, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "添加文件附件" }),
    );
    expect(
      await screen.findByRole("button", { name: "移除文件 测试 报告.pdf" }),
    ).toBeTruthy();

    enter(screen.getByRole("textbox", { name: "描述任务" }));
    await screen.findByRole("textbox", { name: "继续输入" }, waitOptions);
    const task = await selectedTask();
    const event = (await api.taskEvents(task.id, 0, 100)).find(
      ({ event }) => event.type === "turnStarted",
    );
    expect(event?.event).toMatchObject({
      content: [
        { fileRef: { path: "D:/共享资料/测试 报告.pdf", range: null } },
      ],
    });
  } finally {
    prompt.mockRestore();
  }
});

test("routes a native free-chat drop to path and image chips", async () => {
  const listen = vi
    .spyOn(attachments, "listenForNativeDrop")
    .mockReturnValue(() => {});
  const read = vi.spyOn(api, "attachmentReadImage").mockResolvedValue({
    name: "验收截图.png",
    mimeType: "image/png",
    dataBase64: "iVBORw0KGgo=",
  });
  try {
    useUiStore.getState().openNewTask(null);
    render(<App />);
    await screen.findByRole("textbox", { name: "描述任务" }, waitOptions);
    await waitFor(() => expect(listen).toHaveBeenCalled(), waitOptions);
    const path = String.raw`D:\DOWNLO~1\交付 资料\appconfig-102.zip`;
    const image = String.raw`D:\DOWNLO~1\验收截图.png`;
    await act(async () => listen.mock.lastCall?.[1]([path, image]));
    expect(
      await screen.findByRole("button", { name: "移除文件 appconfig-102.zip" }),
    ).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: "移除图片 验收截图.png" }),
    ).toBeTruthy();
    expect(read).toHaveBeenCalledExactlyOnceWith(image);
  } finally {
    listen.mockRestore();
    read.mockRestore();
  }
});

test("defaults to project-free chat, creates three scratch tasks with Ctrl+Enter, then binds a project with @file and image", async () => {
  useUiStore.getState().openNewTask(null);
  render(<App />);

  // New Chat defaults to 无项目, hiding the Git worktree switch.
  const projectTrigger = await screen.findByRole(
    "button",
    { name: "选择项目" },
    waitOptions,
  );
  expect(projectTrigger.textContent).toContain("无项目");
  expect(screen.queryByRole("switch", { name: "独立 worktree" })).toBeNull();

  // Unified ModelEffortPicker opens to Slider view by default on effort-capable model,
  // then clicking `模型名 ›` opens Model/Provider list showing disabled state for notLoggedIn Claude.
  const modelTrigger = await screen.findByRole(
    "button",
    { name: "选择 Provider 与模型" },
    waitOptions,
  );
  await waitFor(
    () => expect((modelTrigger as HTMLButtonElement).disabled).toBe(false),
    waitOptions,
  );
  fireEvent.click(modelTrigger);
  const switchModelBtn = await screen.findByRole(
    "button",
    { name: /切换模型：Gemini 4 Neon/ },
    waitOptions,
  );
  fireEvent.click(switchModelBtn);
  const claudeBtn = await screen.findByRole(
    "button",
    { name: /Claude，未登录/ },
    waitOptions,
  );
  expect(claudeBtn.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(modelTrigger);

  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "描述任务",
  });
  const initial = new Set((await api.taskList()).map(({ id }) => id));

  for (let count = 1; count <= 3; count++) {
    type(input, `/mock basic-chat 批量 ${count}`);
    enter(input, { ctrlKey: true });
    await waitFor(() => expect(input.value).toBe(""), waitOptions);
    expect(useUiStore.getState().view).toBe("newTask");
    const created = (await api.taskList()).filter(({ id }) => !initial.has(id));
    expect(created).toHaveLength(count);
    expect(created.every((t) => t.workspaceId === SCRATCH_WORKSPACE_ID)).toBe(
      true,
    );
    expect(created.every((t) => t.worktree === null)).toBe(true);
  }

  // Bind erow-api project (whose defaultProvider is codex) and test @ file + image.
  act(() => {
    useUiStore.getState().openNewTask("ws-erow-api");
  });
  await waitFor(
    () => expect(projectTrigger.textContent).toContain("erow-api"),
    waitOptions,
  );
  await waitFor(
    () => expect(modelTrigger.textContent).toContain("Codex"),
    waitOptions,
  );
  const next = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "描述任务",
  });
  type(next, '/mock basic-chat 检查 @"文档/设计');
  const file = await screen.findByRole(
    "option",
    { name: "文档/设计 规范/说明 文档.txt" },
    waitOptions,
  );
  fireEvent.click(file);
  expect(next.value).toBe("/mock basic-chat 检查 ");
  expect(
    screen.getByRole("button", { name: "移除文件 说明 文档.txt" }),
  ).toBeTruthy();
  pasteImage(next);
  await screen.findByRole("button", { name: "移除图片 截图.png" }, waitOptions);
  enter(next);
  await screen.findByRole("textbox", { name: "继续输入" }, waitOptions);
  const task = await selectedTask();
  expect(task).toMatchObject({
    workspaceId: "ws-erow-api",
    provider: "codex",
    approvalPolicy: "ask",
    worktree: null,
  });
  const events = await api.taskEvents(task.id, 0, 100);
  const turn = events.find(({ event }) => event.type === "turnStarted")?.event;
  expect(turn).toMatchObject({
    type: "turnStarted",
    content: [
      { text: { text: "/mock basic-chat 检查 " } },
      { fileRef: { path: "文档/设计 规范/说明 文档.txt", range: null } },
      { image: { mimeType: "image/png", dataBase64: "aW1hZ2U=" } },
    ],
  });
  await waitFor(async () => {
    const live = await api.taskEvents(task.id, 0, 100);
    expect(live.some(({ event }) => event.type === "messageDelta")).toBe(true);
    expect(live.some(({ event }) => event.type === "turnCompleted")).toBe(true);
  }, waitOptions);
}, 20_000);

test("allows immediate free-chat creation even when workspaces list is completely empty", async () => {
  await useProvidersStore.getState().load();
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
  useUiStore.getState().openNewTask(null);

  render(<App />);
  // Never blocked by an "添加工作区" empty state.
  expect(screen.queryByRole("heading", { name: "添加工作区" })).toBeNull();
  const input = await screen.findByRole<HTMLTextAreaElement>(
    "textbox",
    { name: "描述任务" },
    waitOptions,
  );
  type(input, "/mock basic-chat 无工作区自由聊");
  enter(input);
  await screen.findByRole("textbox", { name: "继续输入" }, waitOptions);
  const created = await selectedTask();
  expect(created.workspaceId).toBe(SCRATCH_WORKSPACE_ID);
  expect(created.worktree).toBeNull();
}, 20_000);

test("uses task history for slash commands, preserves drafts, and drains an edited queue after approval", async () => {
  const task = await api.taskCreate({
    workspaceId: "ws-braid",
    provider: "agy",
    approvalPolicy: "ask",
    useWorktree: false,
    initialPrompt: [{ text: { text: "/mock permission" } }],
  });

  useTasksStore.getState().upsert(task);
  useUiStore.getState().selectTask(task.id);
  render(<App />);
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "继续输入",
  });
  fireEvent.keyDown(window, { key: "l", ctrlKey: true });
  await waitFor(() => expect(document.activeElement).toBe(input));
  type(input, "/mo");
  await screen.findByRole("option", { name: /\/mock/ }, waitOptions);
  enter(input);
  expect(input.value).toBe("/mock ");

  type(input, "/mock basic-chat 原队首");
  enter(input);
  type(input, "待删除");
  enter(input);
  const composer = input.closest<HTMLElement>("[data-braid-composer]");
  expect(composer).toBeTruthy();
  expect(
    within(composer as HTMLElement).getByRole("button", { name: "停止" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "删除第 2 条排队消息" }));
  fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条排队消息" }));
  const edit = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "编辑排队消息",
  });
  type(edit, "/mock basic-chat 编辑后的队首");
  fireEvent.click(screen.getByRole("button", { name: "保存排队消息" }));

  type(input, "保留的草稿");
  act(() => useUiStore.getState().selectTask("task-idle-unread"));
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: "继续输入" })
      .value,
  ).toBe("");
  act(() => useUiStore.getState().selectTask(task.id));
  const returned = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "继续输入",
  });
  expect(returned.value).toBe("保留的草稿");
  act(() => {
    useProvidersStore.setState(({ providers }) => ({
      providers: providers.map((provider) =>
        provider.id === task.provider
          ? {
              ...provider,
              capabilities: { ...provider.capabilities, images: false },
            }
          : provider,
      ),
    }));
  });
  pasteImage(returned);
  await screen.findByText("当前 Provider 不支持图片附件。", {}, waitOptions);
  expect(
    screen.queryByRole("button", { name: "移除图片 截图.png" }),
  ).toBeNull();

  const conversation = screen
    .getByRole("main")
    .querySelector(".conversation-content");
  if (!conversation) throw new Error("Expected a conversation drop target");
  fireEvent.drop(conversation, {
    dataTransfer: {
      types: ["Files"],
      files: [new File(["ts"], "login.ts", { type: "text/plain" })],
    },
  });
  await screen.findByRole("button", { name: "移除文件 login.ts" }, waitOptions);
  expect(returned.value).toBe("保留的草稿");
  expect(useDraftsStore.getState().drafts[task.id]?.files?.[0].path).toBe(
    "src/auth/login.ts",
  );

  await waitFor(async () => {
    expect(
      (await api.approvalListPending()).some(
        ({ taskId }) => taskId === task.id,
      ),
    ).toBe(true);
  }, waitOptions);
  const approval = (await api.approvalListPending()).find(
    ({ taskId }) => taskId === task.id,
  );
  const allow = approval?.options.find(({ kind }) => kind === "allowOnce");
  if (!approval || !allow) throw new Error("Expected a mock approval");
  await act(() => api.approvalRespond(task.id, approval.requestId, allow.id));
  await waitFor(async () => {
    const events = await api.taskEvents(task.id, 0, 100);
    const turns = events.flatMap(({ event }) =>
      event.type === "turnStarted" ? [event.content] : [],
    );
    expect(turns).toEqual([
      [{ text: { text: "/mock permission" } }],
      [{ text: { text: "/mock basic-chat 编辑后的队首" } }],
    ]);
    expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull();
  }, waitOptions);
  expect(returned.value).toContain("保留的草稿");
}, 20_000);

test("respects the enter-to-send setting and leaves IME confirmation in the input", async () => {
  const task: Task = await api.taskCreate({
    workspaceId: "ws-braid",
    provider: "agy",
    approvalPolicy: "ask",
    useWorktree: false,
    initialPrompt: [],
  });
  useTasksStore.getState().upsert(task);
  useUiStore.getState().selectTask(task.id);
  const { settings } = useSettingsStore.getState();
  useSettingsStore.setState({ settings: { ...settings, enterToSend: false } });
  try {
    render(<App />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "继续输入",
    });
    type(input, "/mock basic-chat 输入法");
    enter(input);
    expect(input.value).toBe("/mock basic-chat 输入法");
    enter(input, { shiftKey: true, isComposing: true });
    expect(input.value).toBe("/mock basic-chat 输入法");
    enter(input, { shiftKey: true });
    await waitFor(() => expect(input.value).toBe(""), waitOptions);
    await waitFor(
      async () =>
        expect(
          (await api.taskEvents(task.id, 0, 100)).some(
            ({ event }) => event.type === "turnStarted",
          ),
        ).toBe(true),
      waitOptions,
    );
  } finally {
    act(() => useSettingsStore.setState({ settings }));
  }
}, 20_000);

test("enables isolated worktree toggle when a Git project is selected and creates a worktree task", async () => {
  await useWorkspacesStore.getState().load();
  useUiStore.getState().openNewTask("ws-braid");
  render(<App />);
  const worktreeSwitch = await screen.findByRole(
    "switch",
    { name: "独立 worktree" },
    waitOptions,
  );
  expect(worktreeSwitch.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(worktreeSwitch);
  expect(worktreeSwitch.getAttribute("aria-checked")).toBe("true");

  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "描述任务",
  });
  type(input, "/mock basic-chat 在隔离分支开发");
  enter(input);

  await screen.findByRole("textbox", { name: "继续输入" }, waitOptions);
  const created = await selectedTask();
  expect(created.worktree).not.toBeNull();
  expect(created.worktree?.branch).toMatch(/^braid\//);
  expect(created.cwd).toBe(created.worktree?.path);
}, 20_000);

test("ModelEffortPicker drives slider and model list across both New Chat and existing tasks, calling taskSetEffort and rolling back on error", async () => {
  await useProvidersStore.getState().load();
  useUiStore.getState().openNewTask(null);
  render(<App />);

  // 1. New Chat opens directly in Slider view for effort-capable default model (`Gemini 4 Neon`)
  const newTrigger = await screen.findByRole(
    "button",
    { name: "选择 Provider 与模型" },
    waitOptions,
  );
  await waitFor(
    () => expect(newTrigger.textContent).toContain("Gemini 4 Neon"),
    waitOptions,
  );
  fireEvent.click(newTrigger);
  const newSlider = await screen.findByRole(
    "slider",
    { name: "思考档位" },
    waitOptions,
  );
  expect(newSlider.getAttribute("aria-valuetext")).toBe("默认");

  // Click stop button (`极高`) updates trigger text immediately
  fireEvent.click(screen.getByRole("button", { name: "极高" }));
  expect(newTrigger.textContent).toContain("极高");

  // Click `模型名 ›` -> enter model list -> pick 3-tier `Gemini 4 Carbon` -> aligns `极高` -> `高` and returns to slider
  fireEvent.click(
    screen.getByRole("button", { name: /切换模型：Gemini 4 Neon/ }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Gemini 4 Carbon" }));
  await screen.findByRole("slider", { name: "思考档位" }, waitOptions);
  expect(newTrigger.textContent).toContain("Gemini 4 Carbon");
  expect(newTrigger.textContent).toContain("高");

  // Pick no-effort model (`Orchestrator (Carbon)`) -> switches model and closes popover
  fireEvent.click(
    screen.getByRole("button", { name: /切换模型：Gemini 4 Carbon/ }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Orchestrator (Carbon)" }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("slider", { name: "思考档位" })).toBeNull(),
  );
  expect(newTrigger.textContent).toContain("Orchestrator (Carbon)");
  expect(newTrigger.textContent).not.toContain("高");

  // 2. Existing task uses the same picker and calls `api.taskSetEffort` + `api.taskSetModel`
  const setEffortSpy = vi.spyOn(api, "taskSetEffort");
  const setModelSpy = vi.spyOn(api, "taskSetModel");

  const existing = await api.taskCreate({
    workspaceId: "ws-braid",
    provider: "agy",
    model: "gemini-4-neon",
    effort: "medium",
    approvalPolicy: "ask",
    useWorktree: false,
    initialPrompt: [],
  });
  act(() => {
    useTasksStore.getState().upsert(existing);
    useUiStore.getState().selectTask(existing.id);
  });

  const taskTrigger = await screen.findByRole(
    "button",
    { name: "切换模型与思考档位" },
    waitOptions,
  );
  await waitFor(() => {
    expect(taskTrigger.textContent).toContain("Gemini 4 Neon");
    expect(taskTrigger.textContent).toContain("中");
    expect((taskTrigger as HTMLButtonElement).disabled).toBe(false);
  }, waitOptions);

  // Open -> defaults to Slider view -> ArrowRight moves `medium` -> `high`
  fireEvent.click(taskTrigger);
  const taskSlider = await screen.findByRole(
    "slider",
    { name: "思考档位" },
    waitOptions,
  );
  fireEvent.keyDown(taskSlider, { key: "ArrowRight" });
  await waitFor(() =>
    expect(setEffortSpy).toHaveBeenCalledWith(existing.id, "high"),
  );
  expect(taskTrigger.textContent).toContain("高");

  // Click stop `极高` -> calls taskSetEffort(xHigh)
  fireEvent.click(screen.getByRole("button", { name: "极高" }));
  await waitFor(() =>
    expect(setEffortSpy).toHaveBeenCalledWith(existing.id, "xHigh"),
  );

  // Switch model to 3-tier `Gemini 4 Carbon` -> aligns `xHigh` -> `high`, calls taskSetModel + taskSetEffort, returns to slider
  fireEvent.click(
    screen.getByRole("button", { name: /切换模型：Gemini 4 Neon/ }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Gemini 4 Carbon" }));
  await waitFor(() => {
    expect(setModelSpy).toHaveBeenCalledWith(existing.id, "gemini-4-carbon");
    expect(setEffortSpy).toHaveBeenCalledWith(existing.id, "high");
  });
  await screen.findByRole("slider", { name: "思考档位" }, waitOptions);

  // Switch model to no-effort `Orchestrator (Carbon)` -> clears effort to null and closes popover
  fireEvent.click(
    screen.getByRole("button", { name: /切换模型：Gemini 4 Carbon/ }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Orchestrator (Carbon)" }),
  );
  await waitFor(() => {
    expect(setModelSpy).toHaveBeenCalledWith(
      existing.id,
      "gemini-pro-orchestrator",
    );
    expect(setEffortSpy).toHaveBeenCalledWith(existing.id, null);
    expect(screen.queryByRole("slider", { name: "思考档位" })).toBeNull();
  });

  // Switch back to effort-capable model, then verify error rollback + toast on failure
  fireEvent.click(taskTrigger);
  fireEvent.click(screen.getByRole("button", { name: "Gemini 4 Neon" }));
  await screen.findByRole("slider", { name: "思考档位" }, waitOptions);
  setEffortSpy.mockRejectedValueOnce(new Error("RPC rejected"));
  fireEvent.click(screen.getByRole("button", { name: "低" }));
  await screen.findByText(/无法切换思考档位/, {}, waitOptions);
  expect(taskTrigger.textContent).not.toContain("低");

  setEffortSpy.mockRestore();
  setModelSpy.mockRestore();
}, 20_000);

test("supports full slash-command completion (including namespaced skills & codex built-ins) on NewTaskView and disconnected tasks", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  useUiStore.getState().openNewTask("ws-braid");
  render(<App />);

  const input = await screen.findByRole<HTMLTextAreaElement>(
    "textbox",
    { name: "描述任务" },
    waitOptions,
  );
  expect(input.placeholder).toContain("/ 使用命令");

  // 1. agy provider shows built-ins + namespaced skills like stitch::generate-design
  type(input, "/");
  await screen.findByRole("option", { name: /\/plan/ }, waitOptions);
  await screen.findByRole(
    "option",
    { name: /\/stitch::generate-design/ },
    waitOptions,
  );

  // Supports `[\w:.-]*` namespace query and inserts a single trailing space
  type(input, "/stitch::gen");
  const skillOpt = await screen.findByRole(
    "option",
    { name: /\/stitch::generate-design/ },
    waitOptions,
  );
  fireEvent.click(skillOpt);
  expect(input.value).toBe("/stitch::generate-design ");

  // 2. Switching to codex workspace loads codex built-in commands + skills
  act(() => {
    useUiStore.getState().openNewTask("ws-erow-api");
  });
  const codexInput = await screen.findByRole<HTMLTextAreaElement>(
    "textbox",
    { name: "描述任务" },
    waitOptions,
  );
  type(codexInput, "/");
  await screen.findByRole(
    "option",
    { name: /^\/compact(?![\w-])/ },
    waitOptions,
  );
  await screen.findByRole(
    "option",
    { name: /^\/review(?![\w-])/ },
    waitOptions,
  );
  await screen.findByRole("option", { name: /^\/plan(?![\w-])/ }, waitOptions);
  await screen.findByRole(
    "option",
    { name: /^\/default(?![\w-])/ },
    waitOptions,
  );
  await screen.findByRole("option", { name: /^\/goal(?![\w-])/ }, waitOptions);
  await screen.findByRole(
    "option",
    { name: /^\/review-pr(?![\w-])/ },
    waitOptions,
  );

  // Description keyword matching works as well
  type(codexInput, "/压缩");
  await screen.findByRole("option", { name: /\/compact/ }, waitOptions);

  // 3. Disconnected existing task falls back to api.providerCommands when transcript has no CommandsAvailable
  const disconnectedTask = await api.taskCreate({
    workspaceId: "ws-erow-api",
    provider: "codex",
    approvalPolicy: "ask",
    useWorktree: false,
    initialPrompt: [],
  });
  act(() => {
    useTasksStore
      .getState()
      .upsert({ ...disconnectedTask, status: "disconnected" });
    useUiStore.getState().selectTask(disconnectedTask.id);
  });
  const composerInput = await screen.findByRole<HTMLTextAreaElement>(
    "textbox",
    { name: "继续输入" },
    waitOptions,
  );
  type(composerInput, "/re");
  await screen.findByRole(
    "option",
    { name: /^\/review(?![\w-])/ },
    waitOptions,
  );
}, 20_000);

test("BranchPicker searches, switches, creates branches with error retention, and passes Worktree baseBranch on taskCreate", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  await api.workspaceGitCheckout("ws-braid", "main", false);
  useUiStore.getState().openNewTask("ws-braid");
  render(<App />);

  // Current branch trigger renders right away for Git workspaces
  const branchTrigger = await screen.findByRole(
    "button",
    { name: /选择分支，当前 main/ },
    waitOptions,
  );
  expect(branchTrigger.textContent).toContain("main");

  // Open popover, search branches, and switch to an existing local branch
  fireEvent.click(branchTrigger);
  const searchInput = await screen.findByRole<HTMLInputElement>(
    "textbox",
    { name: "搜索 Braid 分支" },
    waitOptions,
  );
  fireEvent.change(searchInput, { target: { value: "slash" } });
  const targetOption = await screen.findByRole(
    "option",
    { name: /feat\/slash-commands/ },
    waitOptions,
  );
  fireEvent.click(targetOption);
  await waitFor(
    () => expect(branchTrigger.textContent).toContain("feat/slash-commands"),
    waitOptions,
  );

  // Open create-branch view, verify duplicate branch retains input + shows error, then create new branch
  fireEvent.click(branchTrigger);
  fireEvent.click(
    await screen.findByRole(
      "button",
      { name: "创建并检出新分支…" },
      waitOptions,
    ),
  );
  const createInput = await screen.findByRole<HTMLInputElement>(
    "textbox",
    { name: "新分支名称" },
    waitOptions,
  );
  fireEvent.change(createInput, { target: { value: "main" } });
  fireEvent.keyDown(createInput, { key: "Enter" });
  await screen.findByText(/已存在/, {}, waitOptions);
  expect(createInput.value).toBe("main");

  fireEvent.change(createInput, { target: { value: "feat/wp45-picker" } });
  fireEvent.keyDown(createInput, { key: "Enter" });
  await waitFor(
    () => expect(branchTrigger.textContent).toContain("feat/wp45-picker"),
    waitOptions,
  );

  // Enable Worktree, pick `main` as baseline branch, and verify taskCreate receives baseBranch
  const taskCreateSpy = vi.spyOn(api, "taskCreate");
  const worktreeSwitch = screen.getByRole("switch", { name: "独立 worktree" });
  fireEvent.click(worktreeSwitch);
  expect(branchTrigger.textContent).toBe("基于 feat/wp45-picker");
  fireEvent.click(branchTrigger);
  await screen.findByText(
    /创建独立 Worktree，原目录保持在当前分支/,
    {},
    waitOptions,
  );
  fireEvent.click(await screen.findByRole("option", { name: /^main$/ }));
  expect(branchTrigger.textContent).toBe("基于 main");

  fireEvent.click(worktreeSwitch);
  expect(branchTrigger.textContent).toBe("feat/wp45-picker");
  fireEvent.click(worktreeSwitch);
  fireEvent.click(branchTrigger);
  fireEvent.click(await screen.findByRole("option", { name: /^main$/ }));
  await waitFor(
    () => expect(branchTrigger.textContent).toBe("基于 main"),
    waitOptions,
  );

  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "描述任务",
  });
  type(input, "/mock basic-chat 基于 main 创建 worktree");
  enter(input);

  await screen.findByRole("textbox", { name: "继续输入" }, waitOptions);
  expect(taskCreateSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      workspaceId: "ws-braid",
      useWorktree: true,
      baseBranch: "main",
    }),
  );
  const created = await selectedTask();
  expect(created.worktree?.baseBranch).toBe("main");

  taskCreateSpy.mockRestore();
  await api.workspaceGitCheckout("ws-braid", "main", false);
}, 20_000);

test("shows clear Worktree tooltip on hover and supports smooth pointer dragging on the slim effort slider", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  useUiStore.getState().openNewTask("ws-braid");
  render(<App />);

  const worktreeSwitch = await screen.findByRole(
    "switch",
    { name: "独立 worktree" },
    waitOptions,
  );
  const worktreeContainer = worktreeSwitch.closest(".prompt-worktree");
  expect(worktreeContainer).toBeTruthy();
  fireEvent.focus(worktreeSwitch);
  fireEvent.pointerMove(worktreeContainer as HTMLElement);
  const tooltip = await screen.findByRole("tooltip", {}, waitOptions);
  expect(tooltip.textContent).toContain("独立 Git Worktree");

  // Open effort slider and drag across track starting from a stop dot
  const modelTrigger = await screen.findByRole(
    "button",
    { name: "选择 Provider 与模型" },
    waitOptions,
  );
  await waitFor(
    () => expect((modelTrigger as HTMLButtonElement).disabled).toBe(false),
    waitOptions,
  );
  fireEvent.click(modelTrigger);
  const slider = await screen.findByRole(
    "slider",
    { name: "思考档位" },
    waitOptions,
  );
  vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({
    left: 0,
    right: 200,
    top: 0,
    bottom: 20,
    width: 200,
    height: 20,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  fireEvent.pointerDown(slider, { button: 0, clientX: 10, pointerId: 1 });
  expect(modelTrigger.textContent).toContain("低");
  fireEvent.pointerMove(slider, { clientX: 190, pointerId: 1 });
  expect(modelTrigger.textContent).toContain("极高");
  fireEvent.pointerUp(slider, { pointerId: 1 });
}, 20_000);

test("filters disabledModels in NewTaskView and existing tasks, preserves disabled model on historical tasks, and guides when all models are disabled", async () => {
  await useProvidersStore.getState().load();
  await useProviderConfigsStore.getState().loadConfig("agy");
  await useProviderConfigsStore.getState().updateConfig("agy", {
    disabledModels: ["gemini-4-neon", "gemini-pro-orchestrator"],
  });

  try {
    // 1. NewTaskView automatically skips the disabled default model (`gemini-4-neon`) and picks `Gemini 4 Carbon`.
    useUiStore.getState().openNewTask(null);
    render(<App />);

    const newTrigger = await screen.findByRole(
      "button",
      { name: "选择 Provider 与模型" },
      waitOptions,
    );
    await waitFor(
      () => expect(newTrigger.textContent).toContain("Gemini 4 Carbon"),
      waitOptions,
    );

    fireEvent.click(newTrigger);
    const switchBtn = await screen.findByRole(
      "button",
      { name: /切换模型：Gemini 4 Carbon/ },
      waitOptions,
    );
    fireEvent.click(switchBtn);
    await screen.findByRole(
      "button",
      { name: "Gemini 4 Hydrogen" },
      waitOptions,
    );
    expect(screen.queryByRole("button", { name: "Gemini 4 Neon" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Orchestrator (Carbon)" }),
    ).toBeNull();
    fireEvent.click(newTrigger);

    // 2. Historical task using the now-disabled `gemini-4-neon` displays gracefully, keeps effort slider, and hides it from selectable models.
    const historicalTask = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "agy",
      model: "gemini-4-neon",
      effort: "medium",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    act(() => {
      useTasksStore.getState().upsert(historicalTask);
      useUiStore.getState().selectTask(historicalTask.id);
    });

    const taskTrigger = await screen.findByRole(
      "button",
      { name: "切换模型与思考档位" },
      waitOptions,
    );
    await waitFor(() => {
      expect(taskTrigger.textContent).toContain("Gemini 4 Neon");
      expect(taskTrigger.textContent).toContain("中");
      expect((taskTrigger as HTMLButtonElement).disabled).toBe(false);
    }, waitOptions);

    fireEvent.click(taskTrigger);
    const taskSlider = await screen.findByRole(
      "slider",
      { name: "思考档位" },
      waitOptions,
    );
    fireEvent.keyDown(taskSlider, { key: "ArrowRight" });
    await waitFor(() => expect(taskTrigger.textContent).toContain("高"));

    fireEvent.click(
      screen.getByRole("button", { name: /切换模型：Gemini 4 Neon/ }),
    );
    await screen.findByText(/当前会话模型「Gemini 4 Neon」已在设置中停用/);
    expect(screen.queryByRole("button", { name: "Gemini 4 Neon" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Gemini 4 Hydrogen" }));
    await waitFor(() =>
      expect(taskTrigger.textContent).toContain("Gemini 4 Hydrogen"),
    );

    // 3. Disabling all models shows friendly guidance and navigates to Settings -> Providers.
    await act(async () => {
      await useProviderConfigsStore.getState().updateConfig("agy", {
        disabledModels: [
          "gemini-4-neon",
          "gemini-4-carbon",
          "gemini-4-hydrogen",
          "gemini-pro-orchestrator",
          "claude-sonnet-5-5",
        ],
      });
      useUiStore.getState().openNewTask(null);
    });

    const emptyTrigger = await screen.findByRole(
      "button",
      { name: "选择 Provider 与模型" },
      waitOptions,
    );
    await waitFor(
      () => expect(emptyTrigger.textContent).toContain("已停用全部模型"),
      waitOptions,
    );
    fireEvent.click(emptyTrigger);
    await screen.findByText(/该 Agent 已停用全部模型/);
    fireEvent.click(screen.getByRole("button", { name: "前往设置启用模型" }));
    await waitFor(() => {
      expect(useUiStore.getState().view).toBe("settings");
      expect(useUiStore.getState().settingsCategory).toBe("providers");
    });
  } finally {
    await api.providerConfigSet("agy", {
      processMode: "shared",
      executable: null,
      extraArgs: [],
      env: [],
      enabled: true,
      disabledModels: [],
    });
  }
}, 20_000);

test("initializes NewTaskView worktree switch from settings.defaultUseWorktree, respects manual override, and resets for project-free chats", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  await useSettingsStore.getState().save({ defaultUseWorktree: true });

  try {
    useUiStore.getState().openNewTask("ws-braid");
    render(<App />);

    // Git workspace initializes worktree switch to true when defaultUseWorktree is enabled.
    const worktreeSwitch = await screen.findByRole(
      "switch",
      { name: "独立 worktree" },
      waitOptions,
    );
    expect(worktreeSwitch.getAttribute("aria-checked")).toBe("true");

    // Manual override off is respected for this workspace.
    fireEvent.click(worktreeSwitch);
    expect(worktreeSwitch.getAttribute("aria-checked")).toBe("false");

    // Switching to project-free chat hides worktree switch and forces useWorktree: false.
    act(() => {
      useUiStore.getState().openNewTask(null);
    });
    await waitFor(
      () =>
        expect(
          screen.queryByRole("switch", { name: "独立 worktree" }),
        ).toBeNull(),
      waitOptions,
    );

    // Switching to another Git workspace initializes back to settings.defaultUseWorktree (true).
    act(() => {
      useUiStore.getState().openNewTask("ws-erow-api");
    });
    const erowSwitch = await screen.findByRole(
      "switch",
      { name: "独立 worktree" },
      waitOptions,
    );
    expect(erowSwitch.getAttribute("aria-checked")).toBe("true");
  } finally {
    await useSettingsStore.getState().save({ defaultUseWorktree: false });
  }
}, 20_000);

test("new chats use saved defaults, align effort and preserve manual overrides until the project changes", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  useUiStore.getState().openNewTask(null);
  const { settings: original } = useSettingsStore.getState();
  useSettingsStore.setState({
    settings: {
      ...original,
      defaultProvider: "codex",
      defaultModel: "gpt-5.2-codex",
      defaultEffort: "max",
    },
  });
  const create = vi.spyOn(api, "taskCreate");
  try {
    render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );
    const trigger = await screen.findByRole("button", {
      name: "选择 Provider 与模型",
    });
    const input = screen.getByRole("textbox", { name: "描述任务" });
    await waitFor(() => {
      expect(trigger.textContent).toContain("GPT-5.2 Codex");
      expect(trigger.textContent).toContain("高");
    });

    async function submit(
      message: string,
      call: number,
      options: Partial<Parameters<typeof api.taskCreate>[0]>,
    ) {
      type(input, message);
      enter(input, { ctrlKey: true });
      await waitFor(() =>
        expect(create).toHaveBeenNthCalledWith(
          call,
          expect.objectContaining(options),
        ),
      );
      await waitFor(() => expect(input).toHaveProperty("value", ""));
    }
    await submit("新建默认配置", 1, {
      workspaceId: "",
      provider: "codex",
      model: "gpt-5.2-codex",
      effort: "high",
    });

    fireEvent.click(trigger);
    fireEvent.click(
      screen.getByRole("button", { name: "切换模型：GPT-5.2 Codex" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "GPT-5.3 Codex" }));
    fireEvent.click(screen.getByRole("button", { name: "低" }));
    await submit("使用手动覆盖", 2, {
      provider: "codex",
      model: "gpt-5.3-codex",
      effort: "low",
    });

    fireEvent.keyDown(screen.getByRole("button", { name: "选择项目" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Braid" }));
    await waitFor(() => expect(trigger.textContent).toContain("Gemini 4 Neon"));
    await submit("使用项目 Agent", 3, {
      workspaceId: "ws-braid",
      provider: "agy",
      model: "gemini-4-neon",
      effort: "xHigh",
    });

    if (trigger.getAttribute("aria-expanded") === "false") {
      fireEvent.click(trigger);
    }
    fireEvent.click(await screen.findByRole("button", { name: "低" }));
    expect(trigger.textContent).toContain("低");
    act(() => useUiStore.getState().openNewTask(null));
    await submit("从侧栏返回无项目聊天", 4, {
      workspaceId: "",
      provider: "codex",
      model: "gpt-5.2-codex",
      effort: "high",
    });
  } finally {
    create.mockRestore();
    act(() => useSettingsStore.setState({ settings: original }));
  }
});

test("a failed task can switch model and effort and send a new prompt directly", async () => {
  render(<App />);
  const task = await api.taskCreate({
    workspaceId: "ws-braid",
    provider: "agy",
    model: "gemini-4-neon",
    effort: "medium",
    approvalPolicy: "ask",
    useWorktree: false,
    initialPrompt: [],
  });
  await api.taskPrompt(task.id, [{ text: { text: "/mock crash" } }]);
  await waitFor(
    async () => expect((await api.taskGet(task.id)).status).toBe("failed"),
    waitOptions,
  );
  act(() => {
    useTasksStore.getState().upsert({ ...task, status: "failed" });
    useUiStore.getState().selectTask(task.id);
  });
  const trigger = await screen.findByRole(
    "button",
    { name: "切换模型与思考档位" },
    waitOptions,
  );
  expect((trigger as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(trigger);
  fireEvent.click(
    await screen.findByRole("button", { name: /切换模型：Gemini 4 Neon/ }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Gemini 4 Carbon" }));
  fireEvent.click(await screen.findByRole("button", { name: "高" }));
  await waitFor(
    async () =>
      expect(await api.taskGet(task.id)).toMatchObject({
        model: "gemini-4-carbon",
        effort: "high",
      }),
    waitOptions,
  );
  fireEvent.keyDown(document.activeElement ?? trigger, { key: "Escape" });
  const input = await screen.findByRole("textbox", { name: "继续输入" });
  expect((input as HTMLTextAreaElement).disabled).toBe(false);
  type(input, "/mock basic-chat");
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(async () => {
    const events = await api.taskEvents(task.id, 0, 100);
    const turns = events.flatMap(({ event }) =>
      event.type === "turnStarted" ? [event.content] : [],
    );
    expect(turns.at(-1)).toEqual([{ text: { text: "/mock basic-chat" } }]);
    expect((await api.taskGet(task.id)).status).toBe("idle");
  }, waitOptions);
}, 20_000);

test("FR-WS-04: NewTaskView prioritizes manual > workspace defaults > global defaults", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  const originalSettings = useSettingsStore.getState().settings;
  const originalWorkspaces = useWorkspacesStore.getState().workspaces;

  const createSpy = vi.spyOn(api, "taskCreate").mockImplementation(
    async (input) =>
      ({
        id: `ws-def-${Math.random().toString(36).slice(2)}`,
        workspaceId: input.workspaceId,
        title: input.title ?? "测试",
        provider: input.provider,
        model: input.model ?? null,
        mode: input.mode ?? null,
        effort: input.effort ?? null,
        approvalPolicy: input.approvalPolicy,
        status: "idle",
        unread: false,
        cwd: "D:\\proj\\Braid",
        worktree: null,
        providerSessionId: null,
        diffStats: { files: 0, additions: 0, deletions: 0 },
        pinned: false,
        archived: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        lastEventSeq: 0,
      }) as Task,
  );

  try {
    act(() => {
      useSettingsStore.setState({
        settings: {
          ...originalSettings,
          defaultProvider: "agy",
          defaultModel: "gemini-4-neon",
          defaultEffort: "low",
          defaultApprovalPolicy: "ask",
          defaultUseWorktree: false,
        },
      });
      useWorkspacesStore.setState({
        workspaces: originalWorkspaces.map((ws) =>
          ws.id === "ws-braid"
            ? {
                ...ws,
                defaultProvider: "codex",
                defaultModel: "gpt-5.2-codex",
                defaultEffort: "high",
                defaultApprovalPolicy: "autoEdit",
                defaultUseWorktree: true,
              }
            : ws,
        ),
      });
      useUiStore.getState().openNewTask("ws-braid");
    });

    render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );

    const modelTrigger = await screen.findByRole("button", {
      name: "选择 Provider 与模型",
    });
    await waitFor(() =>
      expect(modelTrigger.textContent).toContain("GPT-5.2 Codex"),
    );
    expect(modelTrigger.textContent).toContain("高");
    expect(
      screen.getByRole("button", { name: "审批策略" }).textContent,
    ).toContain("自动编辑");
    expect(
      screen
        .getByRole("switch", { name: "独立 worktree" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    // Submit using workspace defaults (beating global defaults).
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "描述任务",
    });
    type(input, "使用项目级默认配置");
    enter(input, { ctrlKey: true });
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy.mock.calls[0][0]).toMatchObject({
      workspaceId: "ws-braid",
      provider: "codex",
      model: "gpt-5.2-codex",
      effort: "high",
      approvalPolicy: "autoEdit",
      useWorktree: true,
    });

    // Manual override beats workspace defaults.
    fireEvent.click(screen.getByRole("switch", { name: "独立 worktree" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "审批策略" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "全自动" }));
    await waitFor(() =>
      expect(screen.queryByRole("menuitem", { name: "全自动" })).toBeNull(),
    );
    fireEvent.click(modelTrigger);
    fireEvent.click(
      await screen.findByRole("button", { name: "切换模型：GPT-5.2 Codex" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "GPT-5.3 Codex" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "低" }));
    fireEvent.keyDown(document.activeElement ?? modelTrigger, {
      key: "Escape",
    });

    type(input, "手动覆盖项目级默认");
    enter(input, { ctrlKey: true });
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));
    expect(createSpy.mock.calls[1][0]).toMatchObject({
      workspaceId: "ws-braid",
      provider: "codex",
      model: "gpt-5.3-codex",
      effort: "low",
      approvalPolicy: "fullAuto",
      useWorktree: false,
    });
  } finally {
    createSpy.mockRestore();
    act(() => {
      useSettingsStore.setState({ settings: originalSettings });
      useWorkspacesStore.setState({ workspaces: originalWorkspaces });
    });
  }
}, 15_000);

test("FR-CMP-07: PromptEditor supports ArrowUp/ArrowDown history, draft stashing, multiline safety, and suggestion priority", async () => {
  const task = await api.taskCreate({
    workspaceId: "ws-braid",
    provider: "agy",
    model: "gemini-4-neon",
    mode: "default",
    effort: "medium",
    approvalPolicy: "ask",
    useWorktree: false,
    title: "输入框历史记录测试",
    initialPrompt: [],
  });
  useTasksStore.getState().upsert(task);
  const seededTranscript = applySequentialEvents(
    createTranscriptState(task.id),
    [
      {
        taskId: task.id,
        seq: 1,
        ts: Date.now() - 3000,
        turnId: "t-hist-1",
        event: {
          type: "turnStarted",
          turnId: "t-hist-1",
          content: [{ text: { text: "第一条历史消息" } }],
        },
      },
      {
        taskId: task.id,
        seq: 2,
        ts: Date.now() - 2000,
        turnId: "t-hist-2",
        event: {
          type: "turnStarted",
          turnId: "t-hist-2",
          content: [{ text: { text: "多行历史第一行\n多行历史第二行" } }],
        },
      },
    ],
  );
  useTranscriptStore.setState((store) => ({
    tasks: {
      ...store.tasks,
      [task.id]: { ...seededTranscript, ready: true },
    },
  }));
  useUiStore.getState().selectTask(task.id);
  render(<App />);

  const input = await screen.findByRole<HTMLTextAreaElement>(
    "textbox",
    { name: "继续输入" },
    waitOptions,
  );

  // 1. Type an unsent draft, press ArrowUp -> loads latest multiline history & places caret at 0.
  type(input, "尚未发送的草稿");
  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("多行历史第一行\n多行历史第二行");
  expect(input.selectionStart).toBe(0);

  // 2. Second ArrowUp smoothly advances to older history without getting stuck on multiline entry.
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("第一条历史消息");
  expect(input.selectionStart).toBe(0);

  // 3. ArrowDown walks forward through history, then restores the stashed unsent draft.
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(input.value).toBe("多行历史第一行\n多行历史第二行");
  // Caret is placed at the end (last line), so another ArrowDown restores stashed draft!
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(input.value).toBe("尚未发送的草稿");

  // 4. Multiline draft with caret on line 2: ArrowUp must NOT hijack cursor navigation.
  type(input, "第一行内容\n第二行内容");
  input.setSelectionRange(input.value.length, input.value.length);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("第一行内容\n第二行内容");

  // 5. Modifier key (Shift+ArrowUp) or IME composing must NOT hijack history.
  type(input, "草稿修饰键");
  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: "ArrowUp", shiftKey: true });
  expect(input.value).toBe("草稿修饰键");
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("草稿修饰键");
  fireEvent.compositionEnd(input);

  // 6. When `/` command suggestion popup is open, ArrowUp navigates suggestions instead of history.
  type(input, "/");
  await screen.findByRole("listbox", { name: "可用命令" });
  input.setSelectionRange(1, 1);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("/");
}, 20_000);

test("automatically refreshes isGit for non-git workspaces in NewTaskView and unlocks BranchPicker and Worktree", async () => {
  await useProvidersStore.getState().load();
  const initialWs = {
    id: "ws-empty-cloned-later",
    name: "cloned-later",
    path: "/home/dev/cloned-later",
    isGit: false,
    defaultProvider: null,
    defaultModel: null,
    defaultEffort: null,
    defaultApprovalPolicy: null,
    defaultUseWorktree: null,
    sshHostId: null,
    pinned: false,
    archived: false,
    createdAt: Date.now(),
  };

  useWorkspacesStore.setState({
    workspaces: [initialWs],
    activeWorkspaceId: initialWs.id,
  });
  useUiStore.getState().openNewTask(initialWs.id);

  let resolveRefresh!: (ws: typeof initialWs) => void;
  const refreshPromise = new Promise<typeof initialWs>((resolve) => {
    resolveRefresh = resolve;
  });
  const refreshSpy = vi
    .spyOn(api, "workspaceRefreshGit")
    .mockReturnValue(refreshPromise);
  const branchesSpy = vi.spyOn(api, "workspaceGitBranches").mockResolvedValue({
    current: "main",
    detachedHead: null,
    branches: ["main", "feat/wp88"],
    isDirty: false,
  });

  try {
    render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );

    // Before refresh resolves, BranchPicker and Worktree switch are hidden.
    expect(screen.queryByRole("switch", { name: "独立 worktree" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /当前分支|基线分支/ }),
    ).toBeNull();
    await waitFor(() =>
      expect(refreshSpy).toHaveBeenCalledExactlyOnceWith(initialWs.id),
    );

    // Once backend reports the directory is now a Git repo, both controls appear automatically.
    await act(async () => {
      resolveRefresh({ ...initialWs, isGit: true });
    });

    expect(
      await screen.findByRole("switch", { name: "独立 worktree" }),
    ).toBeTruthy();
    await waitFor(() => expect(branchesSpy).toHaveBeenCalledWith(initialWs.id));
    expect(await screen.findByRole("button", { name: /main/ })).toBeTruthy();
    expect(
      useWorkspacesStore
        .getState()
        .workspaces.find((w) => w.id === initialWs.id)?.isGit,
    ).toBe(true);
  } finally {
    refreshSpy.mockRestore();
    branchesSpy.mockRestore();
  }
});

test("WP-96: NewTaskView shows recent project quick chips and starter prompts, and BranchPicker supports full keyboard navigation with aria-controls", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  await useTasksStore.getState().load();
  await api.workspaceGitCheckout("ws-braid", "main", false);
  useUiStore.getState().openNewTask(null);

  render(
    <TooltipProvider>
      <NewTaskView />
    </TooltipProvider>,
  );

  // Recent projects section lets user pick a project directly from the empty state.
  const recentProjects = screen.getByRole("region", { name: "最近项目" });
  const braidChip = within(recentProjects).getByRole("button", {
    name: "Braid",
  });
  expect(braidChip.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(braidChip);
  await waitFor(() =>
    expect(braidChip.getAttribute("aria-pressed")).toBe("true"),
  );
  expect(useUiStore.getState().newTaskWorkspaceId).toBe("ws-braid");

  // Starter prompt chip prefills the composer draft.
  const starters = screen.getByRole("region", { name: "常用起步提示" });
  fireEvent.click(
    within(starters).getByRole("button", { name: "梳理代码架构" }),
  );
  const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "描述任务",
  });
  expect(textarea.value).toContain("目录结构");

  // BranchPicker exposes aria-controls, aria-activedescendant, and Arrow/Enter/Escape navigation.
  const branchTrigger = await screen.findByRole(
    "button",
    { name: /选择分支，当前 main/ },
    waitOptions,
  );
  fireEvent.click(branchTrigger);
  const searchInput = await screen.findByRole<HTMLInputElement>(
    "textbox",
    { name: "搜索 Braid 分支" },
    waitOptions,
  );
  const listbox = screen.getByRole("listbox", { name: "本地分支" });
  expect(listbox.id).toBeTruthy();
  expect(searchInput.getAttribute("aria-controls")).toBe(listbox.id);
  expect(branchTrigger.getAttribute("aria-controls")).toBe(listbox.id);

  const options = within(listbox).getAllByRole("option");
  expect(options.length).toBeGreaterThanOrEqual(3);
  expect(searchInput.getAttribute("aria-activedescendant")).toBe(options[0].id);

  // ArrowDown moves highlight to the second option and Enter switches to it.
  const secondBranch = options[1].textContent?.trim() ?? "";
  expect(secondBranch).toBeTruthy();
  expect(secondBranch).not.toBe("main");
  fireEvent.keyDown(searchInput, { key: "ArrowDown" });
  expect(searchInput.getAttribute("aria-activedescendant")).toBe(options[1].id);
  expect(options[1].dataset.highlighted).toBe("true");

  fireEvent.keyDown(searchInput, { key: "Enter" });
  await waitFor(
    () => expect(branchTrigger.textContent).toContain(secondBranch),
    waitOptions,
  );

  // Reopen, test End/Home and Escape close.
  fireEvent.click(branchTrigger);
  const searchReopened = await screen.findByRole<HTMLInputElement>(
    "textbox",
    { name: "搜索 Braid 分支" },
    waitOptions,
  );
  const reopenedOptions = within(
    screen.getByRole("listbox", { name: "本地分支" }),
  ).getAllByRole("option");
  fireEvent.keyDown(searchReopened, { key: "End" });
  expect(searchReopened.getAttribute("aria-activedescendant")).toBe(
    reopenedOptions[reopenedOptions.length - 1].id,
  );
  fireEvent.keyDown(searchReopened, { key: "Home" });
  expect(searchReopened.getAttribute("aria-activedescendant")).toBe(
    reopenedOptions[0].id,
  );
  fireEvent.keyDown(searchReopened, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("listbox", { name: "本地分支" })).toBeNull(),
  );
}, 20_000);

test("WP-100: ReviewCommentsTray renders per-task summary, supports edit/delete/clear, sends structured prompt even when input is empty, and preserves on failure", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();

  const taskA = await api.taskCreate({
    workspaceId: "ws-braid",
    provider: "agy",
    model: "gemini-4-neon",
    approvalPolicy: "ask",
    useWorktree: false,
    title: "批注回传测试 A",
    initialPrompt: [],
  });
  const taskB = await api.taskCreate({
    workspaceId: "ws-braid",
    provider: "agy",
    model: "gemini-4-neon",
    approvalPolicy: "ask",
    useWorktree: false,
    title: "批注回传测试 B",
    initialPrompt: [],
  });
  useTasksStore.getState().upsert(taskA);
  useTasksStore.getState().upsert(taskB);

  const commentStore = useReviewCommentsStore.getState();
  const c1 = commentStore.addComment({
    taskId: taskA.id,
    filePath: "src/auth/login.ts",
    startLine: 12,
    endLine: 15,
    side: "new",
    snippet: "if (!token) return false;",
    body: "Throw UnauthorizedError",
  });
  commentStore.addComment({
    taskId: taskA.id,
    filePath: "src/auth/otp.ts",
    startLine: 8,
    endLine: 8,
    side: "old",
    snippet: "const ttl = 60;",
    body: "Keep 120s TTL",
  });

  act(() => {
    useUiStore.getState().selectTask(taskA.id);
    useUiStore.getState().setView("main");
  });

  render(<App />);

  // 1. Task A shows compact ReviewCommentsTray with 2 comments across 2 files
  const tray = await screen.findByRole(
    "region",
    { name: "待发送代码批注" },
    waitOptions,
  );
  expect(tray.textContent).toContain("2 条代码批注 · 涉及 2 个文件");

  // 2. Task B has no comments -> tray is hidden (task isolation)
  act(() => {
    useUiStore.getState().selectTask(taskB.id);
  });
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "待发送代码批注" })).toBeNull(),
  );

  // Switch back to Task A
  act(() => {
    useUiStore.getState().selectTask(taskA.id);
  });
  const trayA = await screen.findByRole(
    "region",
    { name: "待发送代码批注" },
    waitOptions,
  );

  // 3. Expand tray -> edit first comment -> delete second comment -> test clear all -> re-add for send
  fireEvent.click(
    within(trayA).getByRole("button", { name: "展开或收起代码批注列表" }),
  );
  expect(within(trayA).getByText("Throw UnauthorizedError")).toBeTruthy();
  expect(within(trayA).getByText("Keep 120s TTL")).toBeTruthy();

  fireEvent.click(
    within(trayA).getByRole("button", {
      name: "编辑批注 src/auth/login.ts:L12-L15",
    }),
  );
  const editArea = within(trayA).getByRole("textbox", {
    name: "编辑批注 src/auth/login.ts:L12-L15",
  });
  fireEvent.change(editArea, {
    target: { value: "Throw explicit AuthError" },
  });
  fireEvent.keyDown(editArea, { key: "Enter", ctrlKey: true });
  await waitFor(() =>
    expect(within(trayA).getByText("Throw explicit AuthError")).toBeTruthy(),
  );

  fireEvent.click(
    within(trayA).getByRole("button", {
      name: "删除批注 src/auth/otp.ts:L8",
    }),
  );
  await waitFor(() =>
    expect(trayA.textContent).toContain("1 条代码批注 · 涉及 1 个文件"),
  );

  // 4. Failure on taskPrompt preserves pending comments in tray
  const promptSpy = vi
    .spyOn(api, "taskPrompt")
    .mockRejectedValueOnce(new Error("RPC failure"));
  fireEvent.click(
    within(trayA).getByRole("button", { name: "将 1 条代码批注发送给 Agent" }),
  );
  await screen.findByText(/无法发送消息/, {}, waitOptions);
  expect(useReviewCommentsStore.getState().byTask[taskA.id]).toHaveLength(1);

  // 5. Send comments with EMPTY composer text -> succeeds & clears tray
  promptSpy.mockRestore();
  const promptSuccessSpy = vi.spyOn(api, "taskPrompt");
  fireEvent.click(
    within(trayA).getByRole("button", { name: "将 1 条代码批注发送给 Agent" }),
  );
  await waitFor(() => {
    expect(promptSuccessSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "待发送代码批注" })).toBeNull();
  }, waitOptions);

  const sentBlocks1 = promptSuccessSpy.mock.calls[0]?.[1];
  const sentFirstBlock = sentBlocks1?.[0];
  const sentFirstText =
    sentFirstBlock && "text" in sentFirstBlock ? sentFirstBlock.text.text : "";
  expect(sentFirstText).toContain("### `src/auth/login.ts`");
  expect(sentFirstText).toContain("L12-L15");
  expect(sentFirstText).toContain("if (!token) return false;");
  expect(sentFirstText).toContain("Throw explicit AuthError");
  promptSuccessSpy.mockRestore();

  // Wait until taskA returns to idle before second prompt
  await waitFor(
    async () => expect((await api.taskGet(taskA.id)).status).toBe("idle"),
    waitOptions,
  );
  act(() => {
    const latest = useTasksStore
      .getState()
      .tasks.find((t) => t.id === taskA.id);
    if (latest) useTasksStore.getState().upsert({ ...latest, status: "idle" });
  });

  // 6. Add comment + type summary in Composer -> normal send merges both & clears both
  useReviewCommentsStore.getState().addComment({
    taskId: taskA.id,
    filePath: "src/auth/otp.ts",
    startLine: 20,
    endLine: 22,
    side: "new",
    snippet: "return generateOtp();",
    body: "Add rate limit",
  });
  await screen.findByRole("region", { name: "待发送代码批注" }, waitOptions);

  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "继续输入",
  });
  type(input, "请按批注返工并补测试");
  const mergeSpy = vi.spyOn(api, "taskPrompt");
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));

  await waitFor(() => {
    expect(mergeSpy).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    expect(screen.queryByRole("region", { name: "待发送代码批注" })).toBeNull();
  }, waitOptions);

  const mergedBlock = mergeSpy.mock.calls[0]?.[1]?.[0];
  const mergedPayload =
    mergedBlock && "text" in mergedBlock ? mergedBlock.text.text : "";
  expect(mergedPayload).toContain("请按批注返工并补测试");
  expect(mergedPayload).toContain("### `src/auth/otp.ts`");
  expect(mergedPayload).toContain("L20-L22");
  expect(mergedPayload).toContain("Add rate limit");
  mergeSpy.mockRestore();

  // 7. Clear button removes all pending comments for the task without sending
  useReviewCommentsStore.getState().addComment({
    taskId: taskA.id,
    filePath: c1.filePath,
    startLine: 1,
    endLine: 1,
    side: "file",
    snippet: "line 1",
    body: "Temp comment",
  });
  const trayBeforeClear = await screen.findByRole(
    "region",
    { name: "待发送代码批注" },
    waitOptions,
  );
  fireEvent.click(
    within(trayBeforeClear).getByRole("button", {
      name: "清空全部待发代码批注",
    }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "待发送代码批注" })).toBeNull(),
  );
}, 25_000);

function stubMockMicrophone() {
  const stopTrack = vi.fn();
  const mockStream = {
    getTracks: () => [{ stop: stopTrack }],
  } as unknown as MediaStream;
  const getUserMedia = vi.fn().mockResolvedValue(mockStream);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });

  let onProcess:
    | ((event: {
        inputBuffer: { getChannelData: (c: number) => Float32Array };
      }) => void)
    | null = null;

  class StubAudioContext {
    sampleRate = 16_000;
    state = "running";
    destination = {};
    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() };
    }
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.65,
        connect: vi.fn(),
        disconnect: vi.fn(),
        getByteTimeDomainData: (arr: Uint8Array) => arr.fill(180),
      };
    }
    createScriptProcessor() {
      return {
        connect: vi.fn(),
        disconnect: vi.fn(),
        set onaudioprocess(fn:
          | ((event: {
              inputBuffer: { getChannelData: (c: number) => Float32Array };
            }) => void)
          | null,) {
          onProcess = fn;
          // Emit an initial PCM chunk immediately once attached so quick stop() has valid audio.
          if (fn) {
            fn({
              inputBuffer: {
                getChannelData: () => new Float32Array(320).fill(0.2),
              },
            });
          }
        },
        get onaudioprocess() {
          return onProcess;
        },
      };
    }
    createGain() {
      return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    }
    close = vi.fn().mockResolvedValue(undefined);
  }

  vi.stubGlobal("AudioContext", StubAudioContext);
  return { getUserMedia, stopTrack };
}

test("Composer supports voice recording waveform, Esc cancel, transcription insertion preserving existing draft, and permission guidance", async () => {
  const { stopTrack } = stubMockMicrophone();
  await api.voiceConfigSet({
    enabled: true,
    engine: "openaiApi",
    apiBaseUrl: "https://api.openai.com/v1",
    apiModel: "whisper-1",
    apiKeyEnv: "OPENAI_API_KEY",
    language: "zh",
    whisperCliPath: null,
    whisperModelPath: null,
  });

  const task = await api.taskCreate({
    workspaceId: SCRATCH_WORKSPACE_ID,
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    useWorktree: false,
    title: "语音输入测试",
    initialPrompt: [],
  });
  useTasksStore.getState().upsert(task);
  useUiStore.getState().selectTask(task.id);

  const transcribeSpy = vi.spyOn(api, "voiceTranscribe").mockResolvedValue({
    text: "请补充回归测试",
    engine: "openaiApi",
    durationMs: 95,
    language: "zh",
  });

  try {
    render(<App />);

    const input = await screen.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "继续输入" },
      waitOptions,
    );
    type(input, "前置草稿：");

    // 1. Start recording -> waveform capsule + timer appear -> Esc cancels cleanly without transcribing.
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    expect(
      await screen.findByRole("group", { name: "正在录音" }, waitOptions),
    ).toBeTruthy();
    expect(screen.getByText("00:00")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "正在录音" })).toBeNull(),
    );
    expect(transcribeSpy).not.toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("前置草稿：");

    // 2. Record again -> click finish -> transcribes and inserts while preserving existing draft.
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    await screen.findByRole("group", { name: "正在录音" }, waitOptions);
    fireEvent.click(screen.getByRole("button", { name: "完成并转录" }));

    await waitFor(() => {
      expect(transcribeSpy).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("前置草稿：请补充回归测试");
    }, waitOptions);

    // Verify the sent audio payload starts with RIFF....WAVE.
    const sentBase64 = transcribeSpy.mock.calls[0]?.[0]?.audioWavBase64 ?? "";
    const decoded = atob(sentBase64);
    expect(decoded.slice(0, 4)).toBe("RIFF");
    expect(decoded.slice(8, 12)).toBe("WAVE");

    // 3. Permission denied -> displays guidance banner & toast with "前往设置" action.
    const denied = Object.assign(new Error("Denied"), {
      name: "NotAllowedError",
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(denied) },
    });
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    const openSettingsBtn = await screen.findByRole(
      "button",
      { name: "前往设置" },
      waitOptions,
    );
    expect(screen.getAllByText(/麦克风权限被拒绝/).length).toBeGreaterThan(0);
    fireEvent.click(openSettingsBtn);
    await waitFor(() => {
      expect(useUiStore.getState().view).toBe("settings");
      expect(useUiStore.getState().settingsCategory).toBe("general");
    });
  } finally {
    transcribeSpy.mockRestore();
    vi.unstubAllGlobals();
  }
}, 20_000);

test("NewTaskView supports voice transcription preserving existing draft", async () => {
  stubMockMicrophone();
  await api.voiceConfigSet({
    enabled: true,
    engine: "openaiApi",
    apiBaseUrl: "https://api.openai.com/v1",
    apiModel: "whisper-1",
    apiKeyEnv: "OPENAI_API_KEY",
    language: "en",
    whisperCliPath: null,
    whisperModelPath: null,
  });

  const transcribeSpy = vi.spyOn(api, "voiceTranscribe").mockResolvedValue({
    text: "and verify edge cases",
    engine: "openaiApi",
    durationMs: 80,
    language: "en",
  });

  try {
    useUiStore.getState().openNewTask(null);
    render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );

    const input = await screen.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "描述任务" },
      waitOptions,
    );
    type(input, "Refactor voice module");

    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    await screen.findByRole("group", { name: "正在录音" }, waitOptions);
    fireEvent.click(screen.getByRole("button", { name: "完成并转录" }));

    await waitFor(() => {
      expect(transcribeSpy).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("Refactor voice module and verify edge cases");
    }, waitOptions);
  } finally {
    transcribeSpy.mockRestore();
    vi.unstubAllGlobals();
  }
}, 20_000);

test("project-free scratch session allows selecting enabled SSH remote agents and creates a remote scratch task", async () => {
  const hostId = "scratch-remote-box";
  await api.sshHostSave({
    id: hostId,
    name: "Ubuntu Dev",
    host: "ubuntu-dev.local",
    port: 22,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/dev",
    agyCommand: "agy",
    codexCommand: "codex",
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  });
  await useSshHostsStore.getState().load();
  await useProvidersStore.getState().load();

  const taskCreateSpy = vi.spyOn(api, "taskCreate");
  try {
    useUiStore.getState().openNewTask(null);
    render(
      <TooltipProvider>
        <NewTaskView />
      </TooltipProvider>,
    );

    const picker = await screen.findByRole(
      "button",
      { name: "选择 Provider 与模型" },
      waitOptions,
    );
    await waitFor(
      () => expect((picker as HTMLButtonElement).disabled).toBe(false),
      waitOptions,
    );

    // Open picker -> switch to model/provider list view if slider opened first.
    fireEvent.click(picker);
    const switchBtn = screen.queryByRole("button", { name: /^切换模型：/ });
    if (switchBtn) fireEvent.click(switchBtn);

    // Local and SSH host tabs are shown in scratch mode; switch to Ubuntu Dev tab.
    expect(
      await screen.findByRole("tab", { name: "本机" }, waitOptions),
    ).toBeTruthy();
    const sshTab = screen.getByRole("tab", { name: "Ubuntu Dev" });
    fireEvent.click(sshTab);

    const remoteCodexBtn = screen.getByRole("button", {
      name: /Codex · Ubuntu Dev/,
    });
    fireEvent.click(remoteCodexBtn);

    await waitFor(
      () => expect(picker.textContent).toContain("Codex · Ubuntu Dev"),
      waitOptions,
    );

    const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "描述任务",
    });
    type(input, "/mock basic-chat 远端无项目临时会话");
    enter(input);

    await waitFor(
      () =>
        expect(taskCreateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            workspaceId: "",
            provider: `ssh:${hostId}:codex`,
            useWorktree: false,
          }),
        ),
      waitOptions,
    );
    const createdTask = await taskCreateSpy.mock.results[0]?.value;
    expect(createdTask.workspaceId).toBe("__scratch__");
    expect(createdTask.cwd).toBe("/home/dev/.braid/scratch");
    await api.taskDelete(createdTask.id).catch(() => undefined);
  } finally {
    taskCreateSpy.mockRestore();
    await api.sshHostDelete(hostId).catch(() => undefined);
    await useSshHostsStore.getState().load();
    await useProvidersStore.getState().load();
  }
}, 20_000);

function pushTranscriptEvent(
  taskId: string,
  turnId: string | null,
  event: TaskEvent,
) {
  useTranscriptStore.setState((store) => {
    const current = store.tasks[taskId] ?? {
      ...createTranscriptState(taskId),
      ready: true,
    };
    const seq = current.lastSeq + 1;
    return {
      tasks: {
        ...store.tasks,
        [taskId]: applySequentialEvents(current, [
          {
            taskId,
            seq,
            ts: 1_796_364_000_000 + seq,
            turnId,
            event,
          },
        ]),
      },
    };
  });
}

test("supports same-turn steering via button and Ctrl/Cmd+Enter while Enter still queues and renders turnSteered", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  useSettingsStore.setState((state) => ({
    ...state,
    settings: { ...state.settings, enterToSend: true },
  }));

  const turnId = "turn-steer-active-1";
  const task = await api.taskCreate({
    workspaceId: SCRATCH_WORKSPACE_ID,
    provider: "codex",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    useWorktree: false,
    title: "本轮追加交互测试",
    initialPrompt: [],
  });
  useTasksStore.getState().upsert(task);
  useUiStore.getState().selectTask(task.id);

  const probeSpy = vi.spyOn(api, "taskSteeringTurn").mockResolvedValue(turnId);
  const steerSpy = vi
    .spyOn(api, "taskSteer")
    .mockImplementation(async (taskId, activeTurnId, text) => {
      pushTranscriptEvent(taskId, activeTurnId, {
        type: "turnSteered",
        text: text.trim(),
      });
    });
  const promptSpy = vi.spyOn(api, "taskPrompt");
  const origClientHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  const origClientWidth = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 900,
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 760,
  });
  const rectSpy = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(() => new DOMRect(0, 0, 760, 900));

  try {
    render(<App />);
    const input = await screen.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "继续输入" },
      waitOptions,
    );
    await waitFor(() => {
      expect(useTranscriptStore.getState().tasks[task.id]?.ready).toBe(true);
      expect(
        useTasksStore.getState().tasks.some(({ id }) => id === task.id),
      ).toBe(true);
    }, waitOptions);

    act(() => {
      const current = useTasksStore
        .getState()
        .tasks.find(({ id }) => id === task.id);
      if (!current) throw new Error("Expected selected task in store");
      useTasksStore.getState().upsert({ ...current, status: "running" });
      pushTranscriptEvent(task.id, turnId, {
        type: "turnStarted",
        turnId,
        content: [{ text: { text: "先检查登录流程" } }],
      });
      pushTranscriptEvent(task.id, turnId, {
        type: "messageDelta",
        itemId: "msg-steer-1",
        text: "正在分析登录逻辑…",
      });
    });

    const steerBtn = await screen.findByRole<HTMLButtonElement>(
      "button",
      { name: "本轮追加" },
      waitOptions,
    );
    expect(steerBtn.disabled).toBe(true);

    // 1. Clicking "本轮追加" calls taskSteer, clears draft, and renders turnSteered notice.
    type(input, "只改前端样式");
    expect(steerBtn.disabled).toBe(false);
    fireEvent.click(steerBtn);
    await waitFor(() => {
      expect(steerSpy).toHaveBeenCalledWith(task.id, turnId, "只改前端样式");
      expect(input.value).toBe("");
    }, waitOptions);
    await screen.findByText("已接收本轮追加 · 只改前端样式", {}, waitOptions);
    expect(promptSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull();

    // 2. Ctrl+Enter sends same-turn steering and renders turnSteered.
    type(input, "保留原接口签名");
    enter(input, { ctrlKey: true });
    await waitFor(() => {
      expect(steerSpy).toHaveBeenCalledWith(task.id, turnId, "保留原接口签名");
      expect(input.value).toBe("");
    }, waitOptions);
    await screen.findByText("已接收本轮追加 · 保留原接口签名", {}, waitOptions);

    // 3. Cmd+Enter (macOS Meta+Enter) also sends same-turn steering.
    type(input, "同步更新英文文案");
    enter(input, { metaKey: true });
    await waitFor(() => {
      expect(steerSpy).toHaveBeenCalledWith(
        task.id,
        turnId,
        "同步更新英文文案",
      );
      expect(input.value).toBe("");
    }, waitOptions);
    await screen.findByText(
      "已接收本轮追加 · 同步更新英文文案",
      {},
      waitOptions,
    );

    // 4. Plain Enter STILL queues a follow-up instead of steering.
    type(input, "完成后再跑完整回归");
    enter(input);
    const queueRegion = await screen.findByRole(
      "region",
      { name: "发送队列" },
      waitOptions,
    );
    expect(queueRegion.textContent).toContain("排队中 (1)");
    expect(queueRegion.textContent).toContain("完成后再跑完整回归");
    expect(steerSpy).toHaveBeenCalledTimes(3);
    expect(promptSpy).not.toHaveBeenCalled();
  } finally {
    rectSpy.mockRestore();
    if (origClientHeight) {
      Object.defineProperty(
        HTMLElement.prototype,
        "clientHeight",
        origClientHeight,
      );
    }
    if (origClientWidth) {
      Object.defineProperty(
        HTMLElement.prototype,
        "clientWidth",
        origClientWidth,
      );
    }
    probeSpy.mockRestore();
    steerSpy.mockRestore();
    promptSpy.mockRestore();
  }
}, 20_000);

test("disables steering for slash commands, attachments, blockers, archived/unsupported tasks, and keeps draft on failure without downgrading", async () => {
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  useSettingsStore.setState((state) => ({
    ...state,
    settings: { ...state.settings, enterToSend: true },
  }));

  const turnId = "turn-steer-guard-1";
  const codexTask = await api.taskCreate({
    workspaceId: SCRATCH_WORKSPACE_ID,
    provider: "codex",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    useWorktree: false,
    title: "本轮追加护栏测试",
    initialPrompt: [],
  });
  const agyTask = await api.taskCreate({
    workspaceId: SCRATCH_WORKSPACE_ID,
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    useWorktree: false,
    title: "不支持追加的 Agent",
    initialPrompt: [],
  });
  useTasksStore.getState().upsert(codexTask);
  useTasksStore.getState().upsert(agyTask);
  useUiStore.getState().selectTask(codexTask.id);

  const probeSpy = vi
    .spyOn(api, "taskSteeringTurn")
    .mockImplementation(async (id) => (id === codexTask.id ? turnId : null));
  const steerSpy = vi
    .spyOn(api, "taskSteer")
    .mockRejectedValue(new Error("Turn is no longer available for steering"));
  const promptSpy = vi.spyOn(api, "taskPrompt");

  try {
    render(<App />);
    const input = await screen.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "继续输入" },
      waitOptions,
    );
    await waitFor(() => {
      expect(useTranscriptStore.getState().tasks[codexTask.id]?.ready).toBe(
        true,
      );
      expect(
        useTasksStore.getState().tasks.some(({ id }) => id === codexTask.id),
      ).toBe(true);
    }, waitOptions);

    act(() => {
      const current = useTasksStore
        .getState()
        .tasks.find(({ id }) => id === codexTask.id);
      if (!current) throw new Error("Expected codex task in store");
      useTasksStore.getState().upsert({ ...current, status: "running" });
      pushTranscriptEvent(codexTask.id, turnId, {
        type: "turnStarted",
        turnId,
        content: [{ text: { text: "实现新功能" } }],
      });
    });

    const steerBtn = await screen.findByRole<HTMLButtonElement>(
      "button",
      { name: "本轮追加" },
      waitOptions,
    );

    // 1. Slash command disables steering and Ctrl+Enter does neither steer nor queue.
    type(input, "  /compact");
    expect(steerBtn.disabled).toBe(true);
    enter(input, { ctrlKey: true });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull();

    // 2. Image attachment disables steering and Ctrl+Enter does neither steer nor queue.
    type(input, "参考这张图");
    expect(steerBtn.disabled).toBe(false);
    act(() => {
      useDraftsStore.getState().update(codexTask.id, (current) => ({
        ...current,
        images: [
          {
            id: "img-1",
            name: "screen.png",
            mimeType: "image/png",
            dataBase64: "AA==",
          },
        ],
      }));
    });
    expect(steerBtn.disabled).toBe(true);
    enter(input, { ctrlKey: true });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull();

    // 3. File attachment disables steering and Ctrl+Enter does neither steer nor queue.
    act(() => {
      useDraftsStore.getState().update(codexTask.id, (current) => ({
        ...current,
        images: [],
        files: [{ id: "file-1", path: "src/app.ts", name: "app.ts" }],
      }));
    });
    expect(steerBtn.disabled).toBe(true);
    enter(input, { ctrlKey: true });
    expect(steerSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull();

    // 4. Plain text steer failure preserves draft, shows feedback, and NEVER downgrades to prompt/queue.
    act(() => {
      useDraftsStore.getState().update(codexTask.id, () => ({
        text: "请先保留兼容分支",
        images: [],
        files: [],
      }));
    });
    expect(steerBtn.disabled).toBe(false);
    fireEvent.click(steerBtn);
    await screen.findByText(
      /未确认追加成功，草稿已保留.*Turn is no longer available for steering/,
      {},
      waitOptions,
    );
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("请先保留兼容分支");
    expect(promptSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull();

    // 5. Pending approval hides steering control.
    act(() => {
      pushTranscriptEvent(codexTask.id, turnId, {
        type: "permissionRequested",
        requestId: "perm-block-1",
        itemId: "tool-1",
        title: "执行命令",
        detail: "cargo test",
        options: [{ id: "allow", label: "允许", kind: "allowOnce" }],
      });
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "本轮追加" })).toBeNull(),
    );

    // Resolving approval restores steering control.
    act(() => {
      pushTranscriptEvent(codexTask.id, turnId, {
        type: "permissionResolved",
        requestId: "perm-block-1",
        optionId: "allow",
        byPolicy: false,
      });
    });
    await screen.findByRole("button", { name: "本轮追加" }, waitOptions);

    // 6. Pending questionnaire hides steering control.
    act(() => {
      pushTranscriptEvent(codexTask.id, turnId, {
        type: "questionRequested",
        requestId: "q-block-1",
        itemId: "item-q-1",
        title: "请确认方案",
        mode: "promptReply",
        questions: [
          {
            id: "q1",
            header: "方案",
            prompt: "请选择实现方式",
            options: [
              {
                id: "a",
                label: "方案 A",
                description: null,
                recommended: true,
              },
            ],
            multiSelect: false,
            allowOther: false,
            isSecret: false,
          },
        ],
      });
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "本轮追加" })).toBeNull(),
    );

    // Resolving questionnaire restores steering; archiving hides it.
    act(() => {
      pushTranscriptEvent(codexTask.id, turnId, {
        type: "questionResolved",
        requestId: "q-block-1",
        answers: [],
        dismissed: true,
      });
    });
    await screen.findByRole("button", { name: "本轮追加" }, waitOptions);

    act(() => {
      const current = useTasksStore
        .getState()
        .tasks.find(({ id }) => id === codexTask.id);
      if (current) {
        useTasksStore.getState().upsert({ ...current, archived: true });
      }
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "本轮追加" })).toBeNull(),
    );

    // 7. Unsupported provider (`agy`) never renders steering control.
    act(() => {
      useUiStore.getState().selectTask(agyTask.id);
    });
    await waitFor(
      () =>
        expect(useTranscriptStore.getState().tasks[agyTask.id]?.ready).toBe(
          true,
        ),
      waitOptions,
    );
    act(() => {
      const current = useTasksStore
        .getState()
        .tasks.find(({ id }) => id === agyTask.id);
      if (!current) throw new Error("Expected agy task in store");
      useTasksStore.getState().upsert({ ...current, status: "running" });
      pushTranscriptEvent(agyTask.id, "turn-agy-1", {
        type: "turnStarted",
        turnId: "turn-agy-1",
        content: [{ text: { text: "普通执行" } }],
      });
    });
    await waitFor(() => expect(probeSpy).toHaveBeenCalledWith(agyTask.id));
    expect(screen.queryByRole("button", { name: "本轮追加" })).toBeNull();
  } finally {
    probeSpy.mockRestore();
    steerSpy.mockRestore();
    promptSpy.mockRestore();
  }
}, 20_000);

test("Alt+Up edits only the latest queued item and leaves the active draft intact", async () => {
  const task = await api.taskGet("task-idle-unread");
  useTasksStore.getState().upsert({ ...task, status: "running" }, true);
  useUiStore.getState().selectTask(task.id);
  render(
    <TooltipProvider>
      <Composer />
    </TooltipProvider>,
  );
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "继续输入",
  });
  type(input, "第一条");
  enter(input);
  type(input, "最近一条");
  enter(input);
  type(input, "普通草稿");
  expect(screen.getAllByText("等待发送")).toHaveLength(2);
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
  expect(screen.queryByRole("textbox", { name: "编辑排队消息" })).toBeNull();
  fireEvent.compositionEnd(input);
  expect(fireEvent.keyDown(input, { key: "ArrowUp", altKey: true })).toBe(
    false,
  );
  const edit = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "编辑排队消息",
  });
  expect(document.activeElement).toBe(edit);
  expect(edit.value).toBe("最近一条");
  type(edit, "更新后的队尾");
  enter(edit);
  expect(
    restoreQueues()[task.id]?.items.map((item) => item.draft.text),
  ).toEqual(["第一条", "更新后的队尾"]);
  expect(input.value).toBe("普通草稿");
  act(() => useQueueStore.setState({ queues: restoreQueues() }));
  expect(screen.getAllByText("待确认")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "放弃全部" }));
  expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull();
  expect(restoreQueues()[task.id]).toBeUndefined();
  expect(fireEvent.keyDown(input, { key: "ArrowUp", altKey: true })).toBe(true);
  expect(input.value).toBe("普通草稿");
});

test("restored queue waits for confirmation and shows in-flight, failure and retry", async () => {
  const task = await api.taskGet("task-idle-unread");
  useTasksStore.getState().upsert({ ...task, status: "running" }, true);
  useUiStore.getState().selectTask(task.id);
  useQueueStore
    .getState()
    .enqueue(task.id, { text: "重启后的消息", images: [] });
  useQueueStore.setState({ queues: restoreQueues() });
  const send = vi
    .spyOn(api, "taskPrompt")
    .mockRejectedValueOnce(new Error("测试故障"))
    .mockResolvedValue("ok");
  try {
    useTasksStore.getState().upsert({ ...task, status: "idle" }, true);
    render(
      <TooltipProvider>
        <Composer />
      </TooltipProvider>,
    );
    expect(send).not.toHaveBeenCalled();
    expect(
      screen
        .getByText("待确认")
        .closest("[data-state]")
        ?.getAttribute("data-state"),
    ).toBe("needs-confirm");
    fireEvent.click(screen.getByRole("button", { name: "恢复发送" }));
    const sendingBadge = screen.getByText("发送中…");
    expect(
      sendingBadge.closest("[data-state]")?.getAttribute("data-state"),
    ).toBe("sending");
    await screen.findByText(/测试故障/);
    expect(
      screen
        .getByText("发送失败")
        .closest("[data-state]")
        ?.getAttribute("data-state"),
    ).toBe("failed");
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "重试发送" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull(),
    );
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    send.mockRestore();
  }
});

test("Alt+Up works on empty input, Escape cancels edit without stopping running task, and coexists with task-switch shortcuts", async () => {
  const taskA = await api.taskGet("task-idle-unread");
  const taskB = { ...taskA, id: "task-sibling", title: "相邻任务" };
  useTasksStore.setState({
    tasks: [
      { ...taskA, status: "running" },
      { ...taskB, status: "idle" },
    ],
    ready: true,
  });
  useUiStore.getState().selectTask(taskA.id);
  const cancelSpy = vi.spyOn(api, "taskCancel").mockResolvedValue(undefined);
  const unbindShortcuts = bindShortcuts();
  try {
    render(
      <TooltipProvider>
        <Composer />
      </TooltipProvider>,
    );
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "继续输入",
    });
    expect(input.value).toBe("");

    act(() => {
      useQueueStore
        .getState()
        .enqueue(taskA.id, { text: "排队一", images: [] });
      useQueueStore
        .getState()
        .enqueue(taskA.id, { text: "排队二", images: [] });
    });

    // Empty main input: Alt+Up opens inline editor for the latest queued item without switching tasks.
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(useUiStore.getState().selectedTaskId).toBe(taskA.id);
    const edit = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "编辑排队消息",
    });
    expect(document.activeElement).toBe(edit);
    expect(edit.value).toBe("排队二");

    // Pressing Escape cancels editing, restores focus to main composer input, and does NOT trigger Stop.
    fireEvent.keyDown(edit, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "编辑排队消息" })).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(
      useQueueStore
        .getState()
        .queues[taskA.id]?.items.map((item) => item.draft.text),
    ).toEqual(["排队一", "排队二"]);

    // When the only queued item is currently sending, Alt+Up must NOT open the queue editor.
    const onlyItem = useQueueStore.getState().queues[taskA.id]?.items[0];
    if (!onlyItem) throw new Error("Expected queued item");
    act(() => {
      useQueueStore.setState({
        queues: {
          [taskA.id]: {
            items: [onlyItem],
            sendingId: onlyItem.id,
          },
        },
      });
    });
    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(screen.queryByRole("textbox", { name: "编辑排队消息" })).toBeNull();
  } finally {
    unbindShortcuts();
    cancelSpy.mockRestore();
  }
});

test("renders unconfirmed recovery, memory-only warning, and failed-item discard continuing FIFO", async () => {
  const task = await api.taskGet("task-idle-unread");
  useTasksStore.setState({
    tasks: [{ ...task, status: "running" }],
    ready: true,
  });
  useUiStore.getState().selectTask(task.id);

  // Seed an unconfirmed in-flight head + second queued item, then restore as after restart.
  let hold!: (turn: string) => void;
  const send = vi
    .spyOn(api, "taskPrompt")
    .mockReturnValueOnce(
      new Promise((resolve) => {
        hold = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error("通道失败"))
    .mockResolvedValueOnce("turn-fifo-next");
  try {
    useQueueStore
      .getState()
      .enqueue(task.id, { text: "重启前发送中", images: [] });
    useQueueStore
      .getState()
      .enqueue(task.id, { text: "第二条消息", images: [] });
    useTasksStore.setState({
      tasks: [{ ...task, status: "idle", lastEventSeq: task.lastEventSeq + 1 }],
      ready: true,
    });
    expect(send).toHaveBeenCalledTimes(1);

    // Simulate app restart with unconfirmed in-flight record.
    useQueueStore.setState({ queues: restoreQueues() });
    hold("late-ignored");

    render(
      <TooltipProvider>
        <Composer />
      </TooltipProvider>,
    );

    // Unconfirmed state blocks auto-send and shows unconfirmed guidance + Resend / Discard all.
    expect(screen.getByText(/首条消息可能已送达/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "重发并继续" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "放弃全部" })).toBeTruthy();
    expect(screen.getAllByText("待确认")).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(1);

    // Removing the unconfirmed head does NOT auto-send item #2; switches to restored confirmation.
    fireEvent.click(
      screen.getByRole("button", { name: "删除第 1 条排队消息" }),
    );
    expect(screen.getByText(/已恢复队列/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "恢复发送" })).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);

    // Enqueue a 3rd item with an oversized image -> shows memory-only badge & storage status warning.
    act(() => {
      useQueueStore.getState().enqueue(task.id, {
        text: "带大图的消息",
        images: [
          {
            id: "big",
            name: "big.png",
            mimeType: "image/png",
            dataBase64: "B".repeat(MAX_PERSISTED_ITEM_BYTES + 16),
          },
        ],
      });
    });
    expect(screen.getByText("仅内存")).toBeTruthy();
    expect(screen.getByText(/单条附件超限/)).toBeTruthy();

    // Resuming sends item #2 ("第二条消息") which fails; item #3 stays waiting.
    fireEvent.click(screen.getByRole("button", { name: "恢复发送" }));
    await screen.findByText(/通道失败/);
    expect(
      screen
        .getByText("发送失败")
        .closest("[data-state]")
        ?.getAttribute("data-state"),
    ).toBe("failed");
    expect(
      screen
        .getByText("等待发送")
        .closest("[data-state]")
        ?.getAttribute("data-state"),
    ).toBe("waiting");
    expect(screen.getByRole("button", { name: "放弃此条" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试发送" })).toBeTruthy();

    // Clicking "放弃此条" discards ONLY the failed item and dispatches the waiting 3rd item in FIFO order.
    fireEvent.click(screen.getByRole("button", { name: "放弃此条" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "发送队列" })).toBeNull(),
    );
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[1]?.[0]).toEqual({
      text: { text: "带大图的消息" },
    });
  } finally {
    send.mockRestore();
  }
});

test("WP-125 Composer avoids re-rendering on streaming deltas while keeping ArrowUp prompt history up to date", async () => {
  await useProvidersStore.getState().load();
  const task: Task = {
    id: "task-composer-stream-perf",
    workspaceId: SCRATCH_WORKSPACE_ID,
    title: "长会话流式减负",
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "running",
    unread: false,
    cwd: "/tmp/scratch",
    worktree: null,
    providerSessionId: "sess-stream",
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastEventSeq: 0,
  };
  vi.spyOn(api, "taskEvents").mockResolvedValue([]);
  vi.spyOn(api, "taskSteeringTurn").mockResolvedValue(null);

  let state = createTranscriptState(task.id);
  for (let i = 1; i <= 120; i += 1) {
    state = reduce(state, {
      taskId: task.id,
      seq: state.lastSeq + 1,
      ts: 1_000 + i * 10,
      turnId: `t-${i}`,
      event: {
        type: "turnStarted",
        turnId: `t-${i}`,
        content: [{ text: { text: `历史提问 ${i}` } }],
      },
    });
    state = reduce(state, {
      taskId: task.id,
      seq: state.lastSeq + 1,
      ts: 1_005 + i * 10,
      turnId: `t-${i}`,
      event: {
        type: "messageDelta",
        itemId: `m-${i}`,
        text: `历史回复 ${i}`,
      },
    });
  }
  useTasksStore.setState({ tasks: [task], ready: true });
  useUiStore.getState().selectTask(task.id);
  useTranscriptStore.setState({
    tasks: { [task.id]: { ...state, ready: true } },
  });

  const onRender = vi.fn();
  render(
    <TooltipProvider>
      <Profiler id="composer" onRender={onRender}>
        <Composer />
      </Profiler>
    </TooltipProvider>,
  );

  // Wait for initial async probes (e.g. taskSteeringTurn / provider models) to settle.
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "继续输入" })).toBeTruthy(),
  );
  await act(async () => {
    await Promise.resolve();
  });
  const rendersBeforeStream = onRender.mock.calls.length;

  // Stream 20 deltas on the active 120th turn -> Composer must NOT re-render.
  act(() => {
    for (let i = 0; i < 20; i += 1) {
      const current = useTranscriptStore.getState().tasks[task.id];
      const next = reduce(current, {
        taskId: task.id,
        seq: current.lastSeq + 1,
        ts: 5_000 + i,
        turnId: "t-120",
        event:
          i % 2 === 0
            ? { type: "messageDelta", itemId: "m-120", text: `delta-${i} ` }
            : { type: "reasoningDelta", itemId: "r-120", text: `think-${i} ` },
      });
      useTranscriptStore.setState((store) => ({
        tasks: { ...store.tasks, [task.id]: { ...next, ready: true } },
      }));
    }
  });
  expect(onRender.mock.calls.length).toBe(rendersBeforeStream);

  // Appending a new user turn updates userPromptHistory so ArrowUp navigates to it immediately.
  act(() => {
    const current = useTranscriptStore.getState().tasks[task.id];
    const next = reduce(current, {
      taskId: task.id,
      seq: current.lastSeq + 1,
      ts: 6_000,
      turnId: "t-121",
      event: {
        type: "turnStarted",
        turnId: "t-121",
        content: [{ text: { text: "第 121 轮最新提问" } }],
      },
    });
    useTranscriptStore.setState((store) => ({
      tasks: { ...store.tasks, [task.id]: { ...next, ready: true } },
    }));
  });

  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "继续输入",
  });
  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("第 121 轮最新提问");
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("历史提问 120");
});

test("locks composer readOnly during in-flight sendDirect so stray edits cannot leave sent text behind", async () => {
  const task = await api.taskCreate({
    workspaceId: SCRATCH_WORKSPACE_ID,
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    useWorktree: false,
    title: "发送中锁定输入框测试",
    initialPrompt: [],
  });
  useTasksStore.setState({ tasks: [{ ...task, status: "idle" }], ready: true });
  useUiStore.getState().selectTask(task.id);

  let resolveSend!: (turnId: string) => void;
  const promptSpy = vi
    .spyOn(api, "taskPrompt")
    .mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveSend = resolve;
      }),
    )
    .mockRejectedValueOnce(new Error("网络中断"));

  try {
    render(
      <TooltipProvider>
        <Composer />
      </TooltipProvider>,
    );

    const input = await screen.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "继续输入" },
      waitOptions,
    );
    type(input, "待发送消息");
    expect(input.value).toBe("待发送消息");

    // Pressing Enter starts sendDirect and immediately locks input readOnly.
    enter(input);
    await waitFor(() => expect(input.readOnly).toBe(true), waitOptions);

    // Stray change / IME / ArrowUp events while sendDirect is in flight must not corrupt the draft.
    fireEvent.change(input, {
      target: { value: "待发送消息 ", selectionStart: 6, selectionEnd: 6 },
    });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(useDraftsStore.getState().drafts[task.id]?.text).toBe("待发送消息");

    // Once taskPrompt resolves, the draft is guaranteed to clear and input unlocks.
    await act(async () => {
      resolveSend("turn-sent-1");
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(input.value).toBe("");
      expect(input.readOnly).toBe(false);
    }, waitOptions);
    expect(useDraftsStore.getState().drafts[task.id]).toBeUndefined();

    // On send failure, input unlocks and preserves the unsent draft cleanly.
    act(() => {
      const current = useTasksStore
        .getState()
        .tasks.find(({ id }) => id === task.id);
      if (current) {
        useTasksStore.getState().upsert({
          ...current,
          status: "idle",
          lastEventSeq: current.lastEventSeq + 1,
        });
      }
    });
    type(input, "失败保留文本");
    enter(input);
    await screen.findByText(/无法发送消息/, {}, waitOptions);
    expect(input.readOnly).toBe(false);
    expect(input.value).toBe("失败保留文本");
    expect(promptSpy).toHaveBeenCalledTimes(2);
  } finally {
    promptSpy.mockRestore();
  }
});

test("Composer intercepts /login and /logout for built-in agents without calling taskPrompt", async () => {
  const promptSpy = vi.spyOn(api, "taskPrompt");
  useProviderAuthStore.setState({ request: null });
  try {
    const task = await api.taskCreate({
      workspaceId: SCRATCH_WORKSPACE_ID,
      provider: "codex",
      model: null,
      mode: null,
      effort: null,
      approvalPolicy: "ask",
      useWorktree: false,
      title: "Auth slash command test",
      initialPrompt: [],
    });
    useTasksStore.setState({
      tasks: [{ ...task, status: "idle" }],
      ready: true,
    });
    useUiStore.getState().selectTask(task.id);

    render(
      <TooltipProvider delayDuration={0}>
        <Composer />
      </TooltipProvider>,
    );

    const input = await screen.findByRole<HTMLTextAreaElement>(
      "textbox",
      { name: "继续输入" },
      waitOptions,
    );

    // First Enter accepts the `/login` slash completion (`/login `); second Enter submits it.
    type(input, "/login");
    enter(input);
    expect(input.value).toBe("/login ");
    enter(input);
    await waitFor(() => {
      expect(useProviderAuthStore.getState().request).toEqual({
        providerId: "codex",
        action: "login",
        initialTarget: null,
      });
    }, waitOptions);
    expect(input.value).toBe("");
    expect(promptSpy).not.toHaveBeenCalled();

    useProviderAuthStore.setState({ request: null });
    type(input, "/logout");
    enter(input);
    expect(input.value).toBe("/logout ");
    enter(input);
    await waitFor(() => {
      expect(useProviderAuthStore.getState().request).toEqual({
        providerId: "codex",
        action: "logout",
        initialTarget: null,
      });
    }, waitOptions);
    expect(input.value).toBe("");
    expect(promptSpy).not.toHaveBeenCalled();
  } finally {
    useProviderAuthStore.setState({ request: null });
    promptSpy.mockRestore();
  }
});
