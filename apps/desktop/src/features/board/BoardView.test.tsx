import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { api } from "../../lib/ipc";
import { useApprovalsStore } from "../../stores/approvals";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { BoardView } from "./BoardView";

afterEach(() => {
  cleanup();
  useApprovalsStore.getState().reset();
});

test("shows all five mock columns and moves approved and stopped tasks through live updates", async () => {
  await Promise.all([
    useTasksStore.getState().load(),
    useWorkspacesStore.getState().load(),
  ]);
  const stopTasks = useTasksStore.getState().connect();
  const stopApprovals = useApprovalsStore.getState().connect();
  useUiStore.setState({ view: "board", selectedTaskId: null });
  try {
    render(<BoardView />);
    const column = (label: string) =>
      within(screen.getByRole("region", { name: new RegExp(label) }));
    const searchButton = (title: string) => ({ name: new RegExp(`^${title}`) });
    expect(
      column("运行中").getByRole(
        "button",
        searchButton("梳理会话虚拟滚动性能"),
      ),
    ).toBeTruthy();
    expect(
      column("运行中").getByRole(
        "button",
        searchButton("初始化接口性能压测环境"),
      ),
    ).toBeTruthy();
    expect(
      column("待查看").getByRole(
        "button",
        searchButton("登录流程补充 OTP 校验"),
      ),
    ).toBeTruthy();
    expect(
      column("空闲").getByRole("button", searchButton("历史会话")),
    ).toBeTruthy();
    expect(
      column("失败").getByRole("button", searchButton("分析慢查询日志")),
    ).toBeTruthy();

    const failed = await api.taskGet("task-failed");
    expect(failed.lastActivity).toBeTruthy();
    expect(column("失败").getByText(failed.lastActivity ?? "")).toBeTruthy();

    fireEvent.click(
      await column("待审批").findByRole("button", { name: /Allow/ }),
    );
    await waitFor(() =>
      expect(
        column("待查看").getByRole(
          "button",
          searchButton("运行数据库迁移预检脚本"),
        ),
      ).toBeTruthy(),
    );
    fireEvent.click(
      column("运行中").getByRole("button", {
        name: "停止 梳理会话虚拟滚动性能",
      }),
    );
    await waitFor(() =>
      expect(
        column("待查看").getByRole(
          "button",
          searchButton("梳理会话虚拟滚动性能"),
        ),
      ).toBeTruthy(),
    );

    fireEvent.change(screen.getByLabelText("Workspace 筛选"), {
      target: { value: "ws-erow-api" },
    });
    fireEvent.change(screen.getByLabelText("Provider 筛选"), {
      target: { value: "codex" },
    });
    fireEvent.click(screen.getByRole("button", { name: "紧凑表格" }));
    const table = within(screen.getByRole("table"));
    expect(table.getAllByRole("row")).toHaveLength(3);
    fireEvent.click(table.getByRole("button", searchButton("分析慢查询日志")));
    expect(useUiStore.getState()).toMatchObject({
      view: "main",
      selectedTaskId: "task-failed",
    });
  } finally {
    stopTasks();
    stopApprovals();
  }
});
