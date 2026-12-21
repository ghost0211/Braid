import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCommands } from "../../app/commands";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  ImportSessionsDialog,
  openImportSessions,
} from "./ImportSessionsDialog";

vi.mock("../../lib/ipc", async () => {
  const { createMockApi } = await import("../../lib/ipc/mock");
  return { api: createMockApi(), isMockApi: true };
});

async function showDialog(viaPalette = false) {
  render(
    <TooltipProvider>
      <ImportSessionsDialog />
    </TooltipProvider>,
  );
  act(() => {
    if (viaPalette) {
      const command = getCommands().find(
        ({ title }) => title === "导入历史会话",
      );
      expect(command).toBeDefined();
      command?.run();
    } else {
      openImportSessions();
    }
  });
  const dialog = await screen.findByRole("dialog", { name: "导入历史会话" });
  await within(dialog).findByRole("list", { name: "历史会话" });
  return within(dialog);
}

beforeEach(async () => {
  await Promise.all([
    useWorkspacesStore.getState().load(),
    useTasksStore.getState().load(),
  ]);
  useWorkspacesStore.getState().setActiveWorkspace("ws-braid");
});

afterEach(() => {
  const close = screen.queryByRole("button", { name: "关闭导入弹窗" });
  if (close) fireEvent.click(close);
  cleanup();
  vi.restoreAllMocks();
});

describe("导入历史会话", () => {
  it("从命令面板打开，支持多来源筛选并清晰展示来源标签", async () => {
    const scan = vi.spyOn(api, "providerListExternalSessions");
    const dialog = await showDialog(true);
    expect(dialog.getAllByRole("listitem")).toHaveLength(10);
    expect(
      dialog.getAllByText("Antigravity 桌面版").length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      dialog.getAllByText("Antigravity CLI").length,
    ).toBeGreaterThanOrEqual(4);
    expect(dialog.getAllByText("Codex").length).toBeGreaterThanOrEqual(4);
    expect(dialog.getAllByText("Claude Code").length).toBeGreaterThanOrEqual(3);

    // 切换到 Antigravity 桌面版：后端请求 providerId = "agy"，前端仅展示桌面版来源
    fireEvent.click(dialog.getByRole("button", { name: "Antigravity 桌面版" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(2),
    );
    expect(scan).toHaveBeenLastCalledWith("agy", undefined);
    expect(
      dialog.getByText("排查 Antigravity 桌面版历史续聊链路"),
    ).toBeDefined();
    expect(dialog.getByText("评审双栏看板响应式断点设计")).toBeDefined();

    // 切换到 Antigravity CLI：复用同一 providerId = "agy" 的结果，不重复触发扫描
    const agyScanCount = scan.mock.calls.length;
    fireEvent.click(dialog.getByRole("button", { name: "Antigravity CLI" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(3),
    );
    expect(scan).toHaveBeenCalledTimes(agyScanCount);
    expect(dialog.getByText("梳理工作区的导入与切换流程")).toBeDefined();

    // 切换到 Codex 并切回全部
    fireEvent.click(dialog.getByRole("button", { name: "Codex" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(3),
    );
    expect(scan).toHaveBeenLastCalledWith("codex", undefined);

    fireEvent.click(dialog.getByRole("button", { name: "全部" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(10),
    );
    expect(scan).toHaveBeenLastCalledWith(null, undefined);
  });

  it("支持组合来源、仅当前项目、关键词搜索与刷新列表", async () => {
    const scan = vi.spyOn(api, "providerListExternalSessions");
    const dialog = await showDialog();

    fireEvent.click(dialog.getByRole("button", { name: "Codex" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(3),
    );
    fireEvent.click(dialog.getByRole("checkbox", { name: "仅当前项目" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(1),
    );
    expect(scan).toHaveBeenLastCalledWith("codex", "ws-braid");

    fireEvent.change(dialog.getByRole("searchbox"), {
      target: { value: "windows" },
    });
    expect(dialog.getByText("补齐 Windows 中文路径的回归用例")).toBeDefined();
    fireEvent.change(dialog.getByRole("searchbox"), {
      target: { value: "不存在" },
    });
    expect(dialog.getByText("没有符合筛选条件的会话")).toBeDefined();

    const count = scan.mock.calls.length;
    fireEvent.click(dialog.getByRole("button", { name: "刷新列表" }));
    await waitFor(() => expect(scan).toHaveBeenCalledTimes(count + 1));
  });

  it("从已导入项打开原任务", async () => {
    const dialog = await showDialog();
    fireEvent.click(dialog.getByRole("button", { name: "已导入 · 打开" }));
    expect(useUiStore.getState().selectedTaskId).toBe("task-idle-unread");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("导入 Antigravity 桌面版会话，保留 desktop: 前缀并在保存后打开历史对话", async () => {
    const original = api.taskImportExternalSession;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const importTask = vi
      .spyOn(api, "taskImportExternalSession")
      .mockImplementation(async (input) => {
        await gate;
        return original(input);
      });
    const dialog = await showDialog();
    fireEvent.click(dialog.getByRole("button", { name: "Antigravity 桌面版" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(2),
    );
    fireEvent.click(
      dialog.getByRole("button", {
        name: "导入 排查 Antigravity 桌面版历史续聊链路",
      }),
    );
    expect(dialog.getByText("导入中")).toBeDefined();
    expect(
      (
        dialog.getByRole("button", {
          name: "关闭导入弹窗",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(importTask).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "agy",
        providerSessionId: "desktop:agy-desktop-1",
        autoAddWorkspace: false,
      }),
    );
    const id = useUiStore.getState().selectedTaskId;
    expect(id).toBeTruthy();
    if (!id) throw new Error("Imported desktop task was not opened");
    const task = await api.taskGet(id);
    expect(task.status).toBe("disconnected");
    expect(task.providerSessionId).toBe("desktop:agy-desktop-1");
    expect(
      (await api.taskEvents(id, 0, 100)).map(({ event }) => event.type),
    ).toContain("toolCallUpdated");
  });

  it("批量导入，刷新任务和项目，并更新每行状态", async () => {
    const dialog = await showDialog();
    fireEvent.click(
      dialog.getByRole("checkbox", { name: "自动添加未注册的项目" }),
    );
    fireEvent.click(
      dialog.getByRole("checkbox", { name: "选择 检查导出预览的样式与换行" }),
    );
    fireEvent.click(
      dialog.getByRole("checkbox", { name: "选择 记录本地开发环境的启动步骤" }),
    );
    fireEvent.click(dialog.getByRole("button", { name: "导入所选（2）" }));

    expect(await dialog.findByText("已导入 2 个会话")).toBeDefined();
    const tasks = useTasksStore.getState().tasks;
    const newWorkspace = useWorkspacesStore
      .getState()
      .workspaces.find(({ name }) => name === "文档工作台");
    expect(newWorkspace).toBeDefined();
    expect(
      tasks.find(
        ({ providerSessionId }) => providerSessionId === "agy-history-2",
      )?.workspaceId,
    ).toBe(newWorkspace?.id);
    expect(
      tasks.find(
        ({ providerSessionId }) => providerSessionId === "codex-history-3",
      )?.workspaceId,
    ).toBe("__scratch__");
    const rows = dialog.getAllByRole("listitem");
    for (const title of [
      "检查导出预览的样式与换行",
      "记录本地开发环境的启动步骤",
    ]) {
      const row = rows.find((row) => row.textContent?.includes(title));
      expect(row).toBeDefined();
      if (row)
        expect(
          within(row).getByRole("button", { name: "已导入 · 打开" }),
        ).toBeDefined();
    }
  });

  it("支持筛选、展示并导入 OpenCode 来源历史会话", async () => {
    const opencodeSession = {
      provider: "opencode",
      providerSessionId: "ses_opencode_demo_1",
      title: "排查 OpenCode ACP 历史导入链路",
      cwd: "D:\\proj\\Braid",
      updatedAt: Date.now() - 120_000,
      model: "opencode/deepseek-v4.1-flash-free",
      alreadyImportedTaskId: null,
      matchedWorkspaceId: "ws-braid",
      source: "opencode",
    };
    const scan = vi
      .spyOn(api, "providerListExternalSessions")
      .mockImplementation(async (providerId) => {
        if (providerId === "opencode") return [opencodeSession];
        return [opencodeSession];
      });
    const dialog = await showDialog();

    fireEvent.click(dialog.getByRole("button", { name: "OpenCode" }));
    await waitFor(() =>
      expect(scan).toHaveBeenLastCalledWith("opencode", undefined),
    );
    expect(dialog.getAllByRole("listitem")).toHaveLength(1);
    expect(dialog.getByText("排查 OpenCode ACP 历史导入链路")).toBeDefined();
    expect(dialog.getAllByText("OpenCode").length).toBeGreaterThanOrEqual(2);
  });

  it("Kimi Code 支持来源与项目筛选、防重复导入以及导入后恢复续聊", async () => {
    const config = await api.providerConfigGet("kimi");
    await api.providerConfigSet("kimi", { ...config, enabled: true });
    try {
      const scan = vi.spyOn(api, "providerListExternalSessions");
      const dialog = await showDialog();

      // 切换到 Kimi Code 来源，展示来自不同项目的 2 条 Kimi 会话
      fireEvent.click(dialog.getByRole("button", { name: "Kimi Code" }));
      await waitFor(() =>
        expect(dialog.getAllByRole("listitem")).toHaveLength(2),
      );
      expect(scan).toHaveBeenLastCalledWith("kimi", undefined);
      expect(dialog.getByText("检查 Kimi 历史回放")).toBeDefined();
      expect(dialog.getByText("整理 Kimi 会话同步边界")).toBeDefined();

      // 勾选仅当前项目，过滤为当前工作区 ws-braid 下的 1 条 Kimi 会话
      fireEvent.click(dialog.getByRole("checkbox", { name: "仅当前项目" }));
      await waitFor(() =>
        expect(dialog.getAllByRole("listitem")).toHaveLength(1),
      );
      expect(scan).toHaveBeenLastCalledWith("kimi", "ws-braid");
      expect(dialog.queryByText("整理 Kimi 会话同步边界")).toBeNull();

      // 执行导入，校验落盘状态与历史回放事件
      fireEvent.click(
        dialog.getByRole("button", { name: "导入 检查 Kimi 历史回放" }),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      const importedTaskId = useUiStore.getState().selectedTaskId;
      expect(importedTaskId).toBeTruthy();
      if (!importedTaskId) throw new Error("Imported Kimi task was not opened");

      const task = await api.taskGet(importedTaskId);
      expect(task.provider).toBe("kimi");
      expect(task.providerSessionId).toBe("kimi-history-1");
      expect(task.status).toBe("disconnected");
      expect(
        (await api.taskEvents(importedTaskId, 0, 100)).some(
          ({ event }) => event.type === "messageDone",
        ),
      ).toBe(true);

      // 重复导入同一会话返回原任务（防重复导入）
      const duplicate = await api.taskImportExternalSession({
        provider: "kimi",
        providerSessionId: "kimi-history-1",
        autoAddWorkspace: false,
      });
      expect(duplicate.id).toBe(importedTaskId);

      // 重新打开弹窗：同一会话显示「已导入 · 打开」，点击直接回到原任务
      useUiStore.setState({ selectedTaskId: null });
      act(() => {
        openImportSessions();
      });
      const reopenedDialog = await screen.findByRole("dialog", {
        name: "导入历史会话",
      });
      const reopened = within(reopenedDialog);
      await reopened.findByRole("list", { name: "历史会话" });
      fireEvent.click(reopened.getByRole("button", { name: "Kimi Code" }));
      fireEvent.click(reopened.getByRole("checkbox", { name: "仅当前项目" }));
      await waitFor(() =>
        expect(
          reopened.getByRole("button", { name: "已导入 · 打开" }),
        ).toBeDefined(),
      );
      fireEvent.click(reopened.getByRole("button", { name: "已导入 · 打开" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(useUiStore.getState().selectedTaskId).toBe(importedTaskId);

      // 导入后的 Kimi 会话可正常恢复并续聊
      const turnId = await api.taskPrompt(importedTaskId, [
        { text: { text: "继续排查回放边界" } },
      ]);
      expect(turnId).toBeTruthy();
      await api.taskCancel(importedTaskId);
    } finally {
      await api.providerConfigSet("kimi", config);
    }
  });

  it("WP-109: Claude Code 支持来源筛选、项目过滤、防重复导入与续聊闭环", async () => {
    const scan = vi.spyOn(api, "providerListExternalSessions");
    const dialog = await showDialog();

    // 切换到 Claude Code 来源，展示跨项目（含中文空格路径）的 2 条 Claude 会话
    fireEvent.click(dialog.getByRole("button", { name: "Claude Code" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(2),
    );
    expect(scan).toHaveBeenLastCalledWith("claude", undefined);
    expect(
      dialog.getByText("排查 Claude 流式限额事件与重连恢复"),
    ).toBeDefined();
    expect(dialog.getByText("验证中文目录历史导入与续聊")).toBeDefined();

    // 勾选仅当前项目，过滤为当前工作区 ws-braid 下的 1 条 Claude 会话
    fireEvent.click(dialog.getByRole("checkbox", { name: "仅当前项目" }));
    await waitFor(() =>
      expect(dialog.getAllByRole("listitem")).toHaveLength(1),
    );
    expect(scan).toHaveBeenLastCalledWith("claude", "ws-braid");
    expect(dialog.queryByText("验证中文目录历史导入与续聊")).toBeNull();

    // 执行导入并打开，校验落盘字段与历史事件回放
    fireEvent.click(
      dialog.getByRole("button", {
        name: "导入 排查 Claude 流式限额事件与重连恢复",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const importedTaskId = useUiStore.getState().selectedTaskId;
    expect(importedTaskId).toBeTruthy();
    if (!importedTaskId) throw new Error("Imported Claude task was not opened");

    const task = await api.taskGet(importedTaskId);
    expect(task.provider).toBe("claude");
    expect(task.providerSessionId).toBe("claude-history-1");
    expect(task.status).toBe("disconnected");
    expect(
      (await api.taskEvents(importedTaskId, 0, 100)).some(
        ({ event }) => event.type === "messageDone",
      ),
    ).toBe(true);

    // 重复导入同一 Claude 会话返回原任务（防重复导入）
    const duplicate = await api.taskImportExternalSession({
      provider: "claude",
      providerSessionId: "claude-history-1",
      autoAddWorkspace: false,
    });
    expect(duplicate.id).toBe(importedTaskId);

    // 重新打开弹窗：同一会话显示「已导入 · 打开」，点击直达原任务
    useUiStore.setState({ selectedTaskId: null });
    act(() => {
      openImportSessions();
    });
    const reopenedDialog = await screen.findByRole("dialog", {
      name: "导入历史会话",
    });
    const reopened = within(reopenedDialog);
    await reopened.findByRole("list", { name: "历史会话" });
    fireEvent.click(reopened.getByRole("button", { name: "Claude Code" }));
    fireEvent.click(reopened.getByRole("checkbox", { name: "仅当前项目" }));
    await waitFor(() =>
      expect(
        reopened.getByRole("button", { name: "已导入 · 打开" }),
      ).toBeDefined(),
    );
    fireEvent.click(reopened.getByRole("button", { name: "已导入 · 打开" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(useUiStore.getState().selectedTaskId).toBe(importedTaskId);

    // 导入后的 Claude 会话可正常续聊并支持源同步
    const synced = await api.taskSyncExternal(importedTaskId);
    expect(synced.id).toBe(importedTaskId);
    const turnId = await api.taskPrompt(importedTaskId, [
      { text: { text: "继续检查 rate_limit_event 缓存逻辑" } },
    ]);
    expect(turnId).toBeTruthy();
    await api.taskCancel(importedTaskId);
  });
});
