import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useApprovalsStore } from "../../stores/approvals";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { BoardView } from "./BoardView";

afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  useApprovalsStore.getState().reset();
  await useSettingsStore
    .getState()
    .save({ defaultBoardView: "columns", locale: "zh-CN" });
});

test("shows all five mock columns with localized actions & provider names and moves approved and stopped tasks through live updates", async () => {
  await Promise.all([
    useTasksStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useProvidersStore.getState().load(),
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

    // Provider filter shows readable display names instead of raw IDs.
    const providerSelect = screen.getByLabelText("Agent 筛选");
    expect(
      within(providerSelect).getByRole("option", { name: "全部 Agent" }),
    ).toBeTruthy();
    expect(
      within(providerSelect).getByRole("option", {
        name: "Antigravity (agy)",
      }),
    ).toBeTruthy();
    expect(
      within(providerSelect).getByRole("option", { name: "Codex" }),
    ).toBeTruthy();

    // Approval card buttons are localized in Chinese ("允许" / "拒绝").
    expect(
      await column("待审批").findByRole("button", { name: /拒绝/ }),
    ).toBeTruthy();
    fireEvent.click(
      await column("待审批").findByRole("button", { name: /允许/ }),
    );
    await waitFor(() =>
      expect(
        column("待查看").getByRole(
          "button",
          searchButton("运行数据库迁移预检脚本"),
        ),
      ).toBeTruthy(),
    );
    // Once approval column empties, it marks data-empty="true" so it narrows cleanly.
    expect(screen.getByRole("region", { name: /待审批/ }).dataset.empty).toBe(
      "true",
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

    fireEvent.change(screen.getByLabelText("项目筛选"), {
      target: { value: "ws-erow-api" },
    });
    fireEvent.change(providerSelect, {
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

test("renders according to settings.defaultBoardView, writes back on toggle, and keeps view after remount", async () => {
  await Promise.all([
    useTasksStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useSettingsStore.getState().save({ defaultBoardView: "table" }),
  ]);

  const first = render(<BoardView />);
  expect(screen.getByRole("table")).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: "紧凑表格" })
      .getAttribute("aria-pressed"),
  ).toBe("true");

  // Switch to columns -> persists to settings store and IPC.
  fireEvent.click(screen.getByRole("button", { name: "列视图" }));
  expect(screen.queryByRole("table")).toBeNull();
  await waitFor(async () => {
    expect(useSettingsStore.getState().settings.defaultBoardView).toBe(
      "columns",
    );
    expect((await api.settingsGet()).defaultBoardView).toBe("columns");
  });

  // Switch back to table, unmount, and remount -> stays in table view.
  fireEvent.click(screen.getByRole("button", { name: "紧凑表格" }));
  await waitFor(async () => {
    expect(useSettingsStore.getState().settings.defaultBoardView).toBe("table");
    expect((await api.settingsGet()).defaultBoardView).toBe("table");
  });
  first.unmount();

  render(<BoardView />);
  expect(screen.getByRole("table")).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: "紧凑表格" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
});

test("renders overall empty-state guidance with quick new chat action and horizontal scroll cues on narrow overflow", async () => {
  await Promise.all([
    useWorkspacesStore.getState().load(),
    useProvidersStore.getState().load(),
  ]);
  useTasksStore.setState({ tasks: [], ready: true });
  useUiStore.setState({ view: "board", selectedTaskId: null });

  const { rerender } = render(<BoardView />);
  expect(screen.getByText("当前没有进行中的任务")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "新建聊天" }));
  expect(useUiStore.getState().view).toBe("newTask");

  // Populate tasks and simulate horizontal column overflow at 1024px -> scroll hint & right scroll button appear.
  await useTasksStore.getState().load();
  const scrollWidthSpy = vi
    .spyOn(HTMLElement.prototype, "scrollWidth", "get")
    .mockReturnValue(1240);
  const clientWidthSpy = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockReturnValue(920);
  rerender(<BoardView />);
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });

  expect(await screen.findByText(/向右滑动查看其余状态列/)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "向右滚动查看更多列" }),
  ).toBeTruthy();

  scrollWidthSpy.mockRestore();
  clientWidthSpy.mockRestore();
});

test("uses shared WorkspaceHeader and enforces compact table anti-wrap status and anti-clip actions layout", async () => {
  await Promise.all([
    useTasksStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useProvidersStore.getState().load(),
    useSettingsStore.getState().save({ defaultBoardView: "table" }),
  ]);

  const { container } = render(<BoardView />);
  const header = container.querySelector("header.ui-workspace-header");
  expect(header).not.toBeNull();
  expect(
    within(header as HTMLElement).getByRole("heading", {
      level: 1,
      name: "看板",
    }).id,
  ).toBe("board-title");
  expect(header?.querySelector(".ui-workspace-header-icon svg")).not.toBeNull();

  const table = screen.getByRole("table");
  const statusHeader = within(table).getByRole("columnheader", {
    name: "状态",
  });
  const actionsHeader = within(table).getByRole("columnheader", {
    name: "操作",
  });
  expect(statusHeader.classList.contains("board-col-status")).toBe(true);
  expect(actionsHeader.classList.contains("board-col-actions")).toBe(true);
  expect(table.querySelectorAll("td.board-col-status").length).toBeGreaterThan(
    0,
  );
  expect(table.querySelectorAll("td.board-row-actions").length).toBeGreaterThan(
    0,
  );

  // Verify CSS layout rules preventing vertical wrapping in status column and scrollbar clipping in actions column.
  const readLocalText = async (relativePath: string) => {
    const modName = "node:fs";
    const fsMod = (await import(/* @vite-ignore */ modName)) as {
      readFileSync(url: URL, encoding: string): string;
    };
    return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
  };
  const css = await readLocalText("./board.css");
  expect(css).toMatch(/\.board-row-status\s*\{[^}]*white-space:\s*nowrap;/);
  const statusMinWidth = css.match(
    /\.board-col-status\s*\{[^}]*min-width:\s*(\d+)px;[^}]*white-space:\s*nowrap;/,
  );
  expect(statusMinWidth).not.toBeNull();
  expect(Number(statusMinWidth?.[1])).toBeGreaterThanOrEqual(84);
  expect(css).toMatch(
    /\.board-table-scroll\s*\{[^}]*scrollbar-gutter:\s*stable;/,
  );
  expect(css).toMatch(
    /\.board-row-actions\s*\{[^}]*min-width:\s*\d+px;[^}]*padding-inline-end:\s*\d+px;[^}]*text-align:\s*end;[^}]*white-space:\s*nowrap;/,
  );
});
