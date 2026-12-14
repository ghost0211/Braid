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
import { useCompareStore } from "../../stores/compare";
import { useProvidersStore } from "../../stores/providers";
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
  useCompareStore.setState({ comparisons: [], loading: false, ready: false });
  useTasksStore.setState(useTasksStore.getInitialState());
});

test("renders minimalist row: active status dot and agent badge, without timestamp or diff noise", () => {
  const onSelect = vi.fn();
  const { rerender } = render(
    <TooltipProvider>
      <TaskRow task={sampleTask} selected onSelect={onSelect} />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: sampleTask.title });
  expect(button.getAttribute("aria-current")).toBe("true");
  expect(within(button).getByRole("img", { name: "运行中" })).toBeTruthy();
  expect(within(button).getByText("agy")).toBeTruthy();
  expect(
    button.querySelector('.ui-provider-dot[data-provider="agy"]'),
  ).toBeTruthy();
  expect(within(button).queryByText("+128")).toBeNull();
  expect(within(button).queryByText("−41")).toBeNull();
  fireEvent.click(button);
  expect(onSelect).toHaveBeenCalledOnce();

  // Idle read tasks keep the agent badge without rendering an idle status icon.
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
  expect(within(idleButton).getByText("agy")).toBeTruthy();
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

test("WP-104: Kimi Code and MiniMax Code render dedicated short labels and brand dots", () => {
  const kimiTask: Task = {
    ...sampleTask,
    id: "task-kimi-row",
    title: "国产 Coding Agent 对比 · Kimi",
    provider: "kimi",
    status: "idle",
  };
  const minimaxTask: Task = {
    ...sampleTask,
    id: "task-minimax-row",
    title: "国产 Coding Agent 对比 · MiniMax",
    provider: "minimax",
    status: "idle",
  };
  const kimiAcpTask: Task = {
    ...sampleTask,
    id: "task-kimi-acp-row",
    title: "自定义 ACP · Kimi",
    provider: "acp:kimi",
    status: "idle",
  };

  render(
    <TooltipProvider>
      <TaskRow task={kimiTask} selected={false} onSelect={() => undefined} />
      <TaskRow task={minimaxTask} selected={false} onSelect={() => undefined} />
      <TaskRow task={kimiAcpTask} selected={false} onSelect={() => undefined} />
    </TooltipProvider>,
  );

  const kimiRow = screen.getByRole("button", { name: kimiTask.title });
  expect(within(kimiRow).getByText("Kimi")).toBeTruthy();
  expect(
    kimiRow.querySelector('.ui-provider-dot[data-provider="kimi"]'),
  ).toBeTruthy();

  const minimaxRow = screen.getByRole("button", { name: minimaxTask.title });
  expect(within(minimaxRow).getByText("MiniMax")).toBeTruthy();
  expect(
    minimaxRow.querySelector('.ui-provider-dot[data-provider="minimax"]'),
  ).toBeTruthy();

  const acpRow = screen.getByRole("button", { name: kimiAcpTask.title });
  expect(within(acpRow).getByText("Kimi")).toBeTruthy();
  expect(
    acpRow.querySelector('.ui-provider-dot[data-provider="acp:kimi"]'),
  ).toBeTruthy();
});

test("displays distinct Agent badges on Compare tasks so identical truncated titles stay distinguishable", async () => {
  await useProvidersStore.getState().load();
  const cmpAgy: Task = {
    ...sampleTask,
    id: "task-cmp-agy-row",
    title: "为登录流程补充 OTP 双因素校验 · Antigravity (agy)",
    provider: "agy",
    status: "idle",
  };
  const cmpCodex: Task = {
    ...sampleTask,
    id: "task-cmp-codex-row",
    title: "为登录流程补充 OTP 双因素校验 · Codex",
    provider: "codex",
    status: "idle",
  };
  useCompareStore.setState({
    ready: true,
    loading: false,
    comparisons: [
      {
        id: "cmp-1",
        workspaceId: "ws-braid",
        title: "为登录流程补充 OTP 双因素校验",
        promptPreview: "补充 OTP",
        baseBranch: "main",
        useWorktree: true,
        status: "active",
        winnerTaskId: null,
        createdAt: 1,
        updatedAt: 2,
        entries: [
          {
            taskId: cmpAgy.id,
            position: 0,
            label: "Antigravity (agy)",
          },
          {
            taskId: cmpCodex.id,
            position: 1,
            label: "Codex",
          },
        ],
      },
    ],
  });

  render(
    <TooltipProvider>
      <TaskRow task={cmpAgy} selected={false} onSelect={() => undefined} />
      <TaskRow task={cmpCodex} selected={false} onSelect={() => undefined} />
    </TooltipProvider>,
  );

  const agyRow = screen.getByRole("button", { name: cmpAgy.title });
  const codexRow = screen.getByRole("button", { name: cmpCodex.title });
  expect(within(agyRow).getByText("agy")).toBeTruthy();
  expect(
    agyRow.querySelector('.ui-provider-dot[data-provider="agy"]'),
  ).toBeTruthy();
  expect(within(codexRow).getByText("Codex")).toBeTruthy();
  expect(
    codexRow.querySelector('.ui-provider-dot[data-provider="codex"]'),
  ).toBeTruthy();
});
