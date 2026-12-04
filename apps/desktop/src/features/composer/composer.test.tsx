import type { Task } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { App } from "../../App";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";

const waitOptions = { timeout: 5_000 };

afterEach(() => {
  cleanup();
  useDraftsStore.setState({ drafts: {} });
  useDraftsStore.persist.clearStorage();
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

test("creates three tasks with Ctrl+Enter, then opens a fourth and replays its mock events", async () => {
  useUiStore.getState().setView("newTask");
  render(<App />);
  await screen.findByRole("button", { name: "agy" }, waitOptions);
  expect(
    screen
      .getByRole("button", { name: /Claude，未登录/ })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  const worktreeSwitch = screen.getByRole("switch", { name: "独立 worktree" });
  expect(worktreeSwitch.getAttribute("aria-checked")).toBe("false");
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "描述任务",
  });
  const initial = new Set((await api.taskList()).map(({ id }) => id));

  for (let count = 1; count <= 3; count++) {
    type(input, `/mock basic-chat 批量 ${count}`);
    enter(input, { ctrlKey: true });
    await waitFor(() => expect(input.value).toBe(""), waitOptions);
    expect(useUiStore.getState().view).toBe("newTask");
    expect(
      (await api.taskList()).filter(({ id }) => !initial.has(id)),
    ).toHaveLength(count);
  }

  const recent = screen.getByRole("region", { name: "最近工作区" });
  fireEvent.click(within(recent).getByRole("button", { name: "erow-api" }));
  expect(
    screen.getByRole("button", { name: "Codex" }).getAttribute("aria-pressed"),
  ).toBe("true");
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
  expect(next.value).toContain('@"文档/设计 规范/说明 文档.txt"');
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
  await screen.findByRole(
    "button",
    { name: "移除引用 src/auth/login.ts" },
    waitOptions,
  );
  expect(returned.value).toContain("@src/auth/login.ts");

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

test("enables isolated worktree toggle on NewTaskView and creates a worktree task", async () => {
  useUiStore.getState().setView("newTask");
  render(<App />);
  await screen.findByRole("button", { name: "agy" }, waitOptions);
  const worktreeSwitch = screen.getByRole("switch", { name: "独立 worktree" });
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
