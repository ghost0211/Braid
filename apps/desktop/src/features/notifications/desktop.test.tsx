import type { Notification, TaskEventEnvelope } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { bindDesktopNotifications } from "./desktop";
import { NotificationSettings } from "./NotificationSettings";

const native = vi.hoisted(() => ({
  notify: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn(),
  focus: vi.fn().mockResolvedValue(undefined),
  unminimize: vi.fn().mockResolvedValue(undefined),
  attention: vi.fn().mockResolvedValue(undefined),
  isFocused: vi.fn().mockResolvedValue(false),
  unregister: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  isTauri: () => true,
  invoke: native.notify,
  addPluginListener: native.listen,
}));

vi.mock("@tauri-apps/api/window", () => ({
  UserAttentionType: { Informational: 2 },
  getCurrentWindow: () => ({
    isFocused: native.isFocused,
    setFocus: native.focus,
    unminimize: native.unminimize,
    requestUserAttention: native.attention,
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

test("routes notification clicks to their task and honors focus and per-type switches", async () => {
  let click: (event: unknown) => void = () => undefined;
  native.listen.mockImplementation(async (_plugin, _name, callback) => {
    click = callback;
    return { unregister: native.unregister };
  });
  let event: (payload: TaskEventEnvelope) => void = () => undefined;
  let note: (payload: Notification) => void = () => undefined;
  vi.spyOn(api, "onTaskEvent").mockImplementation((callback) => {
    event = callback;
    return () => undefined;
  });
  vi.spyOn(api, "onNotification").mockImplementation((callback) => {
    note = callback;
    return () => undefined;
  });
  const task = await api.taskGet("task-running");
  useTasksStore.setState({ ready: true, tasks: [task] });
  useUiStore.setState({ view: "board", selectedTaskId: null });
  const stop = bindDesktopNotifications();
  const approval = { kind: "approval", taskId: task.id, message: "等待审批" };
  const complete = () =>
    event({
      taskId: task.id,
      seq: 20,
      ts: 0,
      turnId: "turn",
      event: {
        type: "turnCompleted",
        turnId: "turn",
        stopReason: "endTurn",
        usage: null,
        durationMs: 20,
      },
    });
  const titles = () =>
    native.notify.mock.calls.map(([, { options }]) => options.title);
  try {
    native.isFocused.mockResolvedValueOnce(true);
    note(approval);
    await waitFor(() => expect(native.isFocused).toHaveBeenCalledTimes(1));
    expect(native.notify).not.toHaveBeenCalled();

    note(approval);
    await waitFor(() => expect(titles()).toEqual(["Braid · 需要审批"]));
    expect(native.attention).toHaveBeenCalledOnce();
    click({
      actionId: "tap",
      notification: { extra: { braidTaskId: task.id } },
    });
    await waitFor(() =>
      expect(useUiStore.getState()).toMatchObject({
        view: "main",
        selectedTaskId: task.id,
      }),
    );
    expect(native.unminimize).toHaveBeenCalledOnce();
    expect(native.focus).toHaveBeenCalledOnce();

    render(<NotificationSettings />);
    fireEvent.click(screen.getByRole("switch", { name: "任务完成" }));
    expect(
      JSON.parse(localStorage.getItem("braid.desktop-notifications") ?? "{}")
        .state.enabled.completed,
    ).toBe(false);
    await act(async () => complete());
    expect(titles()).toHaveLength(1);
    fireEvent.click(screen.getByRole("switch", { name: "任务完成" }));
    await act(async () => {
      complete();
      useTasksStore
        .getState()
        .upsert({ ...task, status: "failed", lastActivity: "错误详情" });
      useTasksStore
        .getState()
        .upsert({ ...task, status: "failed", lastActivity: "后续元数据" });
    });
    await waitFor(() =>
      expect(titles()).toEqual([
        "Braid · 需要审批",
        "Braid · 任务完成",
        "Braid · 任务失败",
      ]),
    );
  } finally {
    stop();
  }
  await waitFor(() => expect(native.unregister).toHaveBeenCalledOnce());
});
