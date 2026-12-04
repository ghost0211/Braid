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
import { SCRATCH_WORKSPACE_ID } from "../../stores/workspaces";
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

test("renders minimalist row: active status dot only, no provider dot, timestamp, or diff noise", () => {
  const onSelect = vi.fn();
  const { rerender } = render(
    <TooltipProvider>
      <TaskRow task={sampleTask} selected onSelect={onSelect} />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: sampleTask.title });
  expect(button.getAttribute("aria-current")).toBe("true");
  expect(within(button).getByRole("img", { name: "运行中" })).toBeTruthy();
  expect(within(button).queryByRole("img", { name: "agy" })).toBeNull();
  expect(within(button).queryByText("+128")).toBeNull();
  expect(within(button).queryByText("−41")).toBeNull();
  fireEvent.click(button);
  expect(onSelect).toHaveBeenCalledOnce();

  // Idle read tasks stay completely clean without hollow circles or dots.
  rerender(
    <TooltipProvider>
      <TaskRow
        task={{ ...sampleTask, status: "idle", unread: false }}
        selected={false}
        onSelect={onSelect}
      />
    </TooltipProvider>,
  );
  const idleButton = screen.getByRole("button", { name: sampleTask.title });
  expect(within(idleButton).queryByRole("img")).toBeNull();
});

test("requires confirmation before deleting and hides editor action for scratch tasks", async () => {
  const scratchTask: Task = {
    ...sampleTask,
    id: "task-row-scratch",
    workspaceId: SCRATCH_WORKSPACE_ID,
    title: "自由聊天会话",
    status: "idle",
  };
  const deleteSpy = vi.spyOn(api, "taskDelete").mockResolvedValue(undefined);
  useTasksStore.setState({ tasks: [scratchTask] });
  render(
    <TooltipProvider>
      <TaskRow task={scratchTask} selected={false} onSelect={() => undefined} />
    </TooltipProvider>,
  );
  fireEvent.contextMenu(
    screen.getByRole("button", { name: scratchTask.title }),
  );
  expect(screen.queryByRole("menuitem", { name: "在编辑器打开" })).toBeNull();
  fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
  const dialog = await screen.findByRole("dialog", { name: "删除任务" });
  expect(useTasksStore.getState().tasks).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
  await vi.waitFor(() =>
    expect(useTasksStore.getState().tasks).toHaveLength(0),
  );
  expect(deleteSpy).toHaveBeenCalledWith(scratchTask.id);
});
