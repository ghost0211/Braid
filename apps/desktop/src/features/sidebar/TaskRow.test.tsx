import type { Task } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { TaskRow } from "./TaskRow";

const sampleTask: Task = {
  id: "task-row-sample",
  workspaceId: "ws-braid",
  title: "重构登录流程支持 OTP",
  provider: "agy",
  model: "gemini-4-neon",
  mode: "default",
  effort: "high",
  approvalPolicy: "ask",
  status: "running",
  unread: false,
  cwd: "D:/proj/Braid",
  worktree: null,
  providerSessionId: null,
  diffStats: { files: 4, additions: 128, deletions: 41 },
  pinned: false,
  archived: false,
  createdAt: Date.now() - 180_000,
  updatedAt: Date.now() - 180_000,
  lastEventSeq: 1,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTasksStore.setState(useTasksStore.getInitialState());
});

test("renders selection, task state, provider and diff stats", () => {
  const onSelect = vi.fn();
  const task = sampleTask;
  render(
    <TooltipProvider>
      <TaskRow task={task} selected onSelect={onSelect} />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: task.title });
  expect(button.getAttribute("aria-current")).toBe("true");
  expect(within(button).getByRole("img", { name: "运行中" })).toBeTruthy();
  expect(within(button).getByRole("img", { name: "agy" })).toBeTruthy();
  expect(within(button).getByText("+128")).toBeTruthy();
  expect(within(button).getByText("−41")).toBeTruthy();
  fireEvent.click(button);
  expect(onSelect).toHaveBeenCalledOnce();
});

test("requires confirmation before deleting from the context menu", async () => {
  const task = sampleTask;
  const deleteSpy = vi.spyOn(api, "taskDelete").mockResolvedValue(undefined);
  useTasksStore.setState({ tasks: [task] });
  render(
    <TooltipProvider>
      <TaskRow task={task} selected={false} onSelect={() => undefined} />
    </TooltipProvider>,
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: task.title }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
  const dialog = await screen.findByRole("dialog", { name: "删除任务" });
  expect(useTasksStore.getState().tasks).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
  await vi.waitFor(() =>
    expect(useTasksStore.getState().tasks).toHaveLength(0),
  );
  expect(deleteSpy).toHaveBeenCalledWith(task.id);
});
