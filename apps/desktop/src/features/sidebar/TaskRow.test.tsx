import type { Task } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useCompareStore } from "../../stores/compare";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { resetTerminalStore, useTerminalStore } from "../terminal/store";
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
  resetTerminalStore();
  useCompareStore.setState({ comparisons: [], loading: false, ready: false });
  useTasksStore.setState(useTasksStore.getInitialState());
  useUiStore.setState({
    selectedTaskId: null,
    rightPanelOpen: false,
    rightTab: "changes",
  });
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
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

test("WP-114: context menu supports native CLI actions, detach-first builtin launch, copy command/session ID, and disabled states", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const idleCodex: Task = {
    ...sampleTask,
    id: "task-cli-row-codex",
    title: "Codex 原生接续任务",
    provider: "codex",
    status: "idle",
    providerSessionId: "codex-thread-99",
  };
  const noSessionTask: Task = {
    ...sampleTask,
    id: "task-cli-row-nosid",
    title: "无会话ID任务",
    provider: "codex",
    status: "idle",
    providerSessionId: null,
  };
  const remoteTask: Task = {
    ...sampleTask,
    id: "task-cli-row-ssh",
    workspaceId: "ws-remote-ssh",
    title: "远端 SSH 任务",
    provider: "ssh:ubuntu-dev:claude",
    status: "idle",
    cwd: "/home/dev/repo",
    providerSessionId: "claude-remote-1",
  };

  useTasksStore.setState({
    tasks: [idleCodex, noSessionTask, remoteTask],
    ready: true,
  });
  useWorkspacesStore.setState({
    workspaces: [
      {
        id: "ws-braid",
        name: "Braid",
        path: "D:/proj/Braid",
        sshHostId: null,
        isGit: true,
        defaultProvider: null,
        pinned: false,
        archived: false,
        createdAt: 1,
      },
      {
        id: "ws-remote-ssh",
        name: "Remote",
        path: "/home/dev/repo",
        sshHostId: "ubuntu-dev",
        isGit: true,
        defaultProvider: null,
        pinned: false,
        archived: false,
        createdAt: 2,
      },
    ],
  });

  const resumeInfoSpy = vi
    .spyOn(api, "taskCliResumeInfo")
    .mockImplementation(async (taskId) => {
      if (taskId === idleCodex.id) {
        return {
          supported: true,
          providerSessionId: "codex-thread-99",
          commandLine: "codex resume codex-thread-99",
          argv: ["codex", "resume", "codex-thread-99"],
          cwd: idleCodex.cwd,
          isRemote: false,
          canSyncBack: true,
          unsupportedReason: null,
        };
      }
      if (taskId === remoteTask.id) {
        return {
          supported: true,
          providerSessionId: "claude-remote-1",
          commandLine:
            "ssh -t -- dev.example.com 'cd -P -- '\\''/home/dev/repo'\\'' && claude --resume claude-remote-1'",
          argv: ["ssh", "-t", "--", "dev.example.com", "cd ..."],
          cwd: remoteTask.cwd,
          isRemote: true,
          canSyncBack: false,
          unsupportedReason: null,
        };
      }
      return {
        supported: false,
        providerSessionId: null,
        commandLine: null,
        argv: [],
        cwd: noSessionTask.cwd,
        isRemote: false,
        canSyncBack: false,
        unsupportedReason: "尚未分配会话 ID",
      };
    });
  const detachSpy = vi.spyOn(api, "taskDetachForCli").mockResolvedValue({
    supported: true,
    providerSessionId: "codex-thread-99",
    commandLine: "codex resume codex-thread-99",
    argv: ["codex", "resume", "codex-thread-99"],
    cwd: idleCodex.cwd,
    isRemote: false,
    canSyncBack: true,
    unsupportedReason: null,
  });
  const launchSpy = vi
    .spyOn(useTerminalStore.getState(), "launchCommandTab")
    .mockResolvedValue("term-wp114");
  const openExternalSpy = vi
    .spyOn(api, "taskOpenInExternalTerminal")
    .mockResolvedValue(undefined);

  render(
    <TooltipProvider>
      <TaskRow task={idleCodex} selected={false} onSelect={() => undefined} />
      <TaskRow
        task={noSessionTask}
        selected={false}
        onSelect={() => undefined}
      />
      <TaskRow task={remoteTask} selected={false} onSelect={() => undefined} />
    </TooltipProvider>,
  );

  // 1. Copy native resume command.
  fireEvent.contextMenu(screen.getByRole("button", { name: idleCodex.title }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "复制原生恢复命令" }),
  );
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("codex resume codex-thread-99"),
  );
  expect(resumeInfoSpy).toHaveBeenCalledWith(idleCodex.id);

  // 2. Copy session ID.
  fireEvent.contextMenu(screen.getByRole("button", { name: idleCodex.title }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "复制会话 ID" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("codex-thread-99"),
  );

  // 3. Continue in built-in terminal detaches first and launches command tab.
  fireEvent.contextMenu(screen.getByRole("button", { name: idleCodex.title }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "在内置终端继续" }),
  );
  await waitFor(() => expect(detachSpy).toHaveBeenCalledWith(idleCodex.id));
  await waitFor(() =>
    expect(launchSpy).toHaveBeenCalledWith(
      idleCodex.id,
      "Codex CLI",
      "codex resume codex-thread-99",
      { canSyncBack: true },
    ),
  );
  expect(useUiStore.getState().rightPanelOpen).toBe(true);
  expect(useUiStore.getState().rightTab).toBe("terminal");

  // 4. Continue in system terminal invokes taskOpenInExternalTerminal.
  fireEvent.contextMenu(screen.getByRole("button", { name: idleCodex.title }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "在系统终端继续" }),
  );
  await waitFor(() =>
    expect(openExternalSpy).toHaveBeenCalledWith(idleCodex.id),
  );

  // 5. Missing providerSessionId disables all 4 CLI items including Copy Session ID.
  fireEvent.contextMenu(
    screen.getByRole("button", { name: noSessionTask.title }),
  );
  const copySidDisabled = await screen.findByRole("menuitem", {
    name: "复制会话 ID",
  });
  expect(copySidDisabled.getAttribute("aria-disabled")).toBe("true");
  expect(
    screen
      .getByRole("menuitem", { name: "在内置终端继续" })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  fireEvent.keyDown(copySidDisabled, { key: "Escape" });

  // 6. SSH remote task disables built-in terminal item while enabling system terminal.
  fireEvent.contextMenu(
    await screen.findByRole("button", { name: remoteTask.title }),
  );
  const remoteBuiltin = await screen.findByRole("menuitem", {
    name: "在内置终端继续",
  });
  expect(remoteBuiltin.getAttribute("aria-disabled")).toBe("true");
  const remoteExternal = screen.getByRole("menuitem", {
    name: "在系统终端继续",
  });
  expect(remoteExternal.getAttribute("aria-disabled")).toBeNull();
  fireEvent.keyDown(remoteExternal, { key: "Escape" });

  // 7. Running task with a session ID disables built-in & system terminal launch while keeping Copy Session ID enabled.
  const runningWithSid: Task = {
    ...sampleTask,
    id: "task-cli-row-running-sid",
    title: "运行中带会话ID任务",
    provider: "codex",
    status: "running",
    providerSessionId: "codex-running-7",
  };
  useTasksStore.setState({
    tasks: [idleCodex, noSessionTask, remoteTask, runningWithSid],
    ready: true,
  });
  resumeInfoSpy.mockResolvedValueOnce({
    supported: true,
    providerSessionId: "codex-running-7",
    commandLine: "codex resume codex-running-7",
    argv: ["codex", "resume", "codex-running-7"],
    cwd: runningWithSid.cwd,
    isRemote: false,
    canSyncBack: true,
    unsupportedReason: null,
  });
  render(
    <TooltipProvider>
      <TaskRow
        task={runningWithSid}
        selected={false}
        onSelect={() => undefined}
      />
    </TooltipProvider>,
  );
  fireEvent.contextMenu(
    await screen.findByRole("button", { name: runningWithSid.title }),
  );
  expect(
    (
      await screen.findByRole("menuitem", { name: "在内置终端继续" })
    ).getAttribute("aria-disabled"),
  ).toBe("true");
  expect(
    screen
      .getByRole("menuitem", { name: "在系统终端继续" })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  expect(
    screen
      .getByRole("menuitem", { name: "复制会话 ID" })
      .getAttribute("aria-disabled"),
  ).toBeNull();
});
