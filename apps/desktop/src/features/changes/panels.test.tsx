import type { Task, TaskEvent, TaskEventEnvelope } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api, type BraidApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { PlanPanel } from "../plan";
import { ChangesPanel, FilesPanel, InfoPanel } from "./index";

function renderWithUi(element: ReactElement) {
  return render(<TooltipProvider>{element}</TooltipProvider>);
}

async function hydrateStores() {
  await Promise.all([
    useProvidersStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useTasksStore.getState().load(),
  ]);
}

beforeEach(async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  await hydrateStores();
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await useSettingsStore.getState().save({ defaultDiffMode: "unified" });
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    rightTab: "changes",
    rightPanelPayload: undefined,
  });
});

describe("WP-20 Right Panel", () => {
  test("ChangesPanel displays 3 tool-heavy files, switches unified/split, and responds to openRightPanel", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("changes");
    });

    renderWithUi(<ChangesPanel />);

    const fileList = await screen.findByRole("list", { name: "改动文件列表" });
    const rows = within(fileList).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(fileList.textContent).toContain("src/auth/otp.ts");
    expect(fileList.textContent).toContain("src/auth/login.ts");
    expect(fileList.textContent).toContain("tests/login.spec.ts");

    await waitFor(() => {
      expect(
        document.querySelector(".diff-viewer")?.getAttribute("data-mode"),
      ).toBe("unified");
    });

    fireEvent.click(screen.getByRole("button", { name: "并排" }));
    await waitFor(() => {
      expect(
        document.querySelector(".diff-viewer")?.getAttribute("data-mode"),
      ).toBe("split");
      expect(document.querySelectorAll(".diff-viewer .cm-editor").length).toBe(
        2,
      );
    });

    act(() => {
      useUiStore
        .getState()
        .openRightPanel("changes", { path: "tests/login.spec.ts" });
    });

    await waitFor(() => {
      const activeBtn = within(fileList).getByRole("button", {
        name: /tests\/login\.spec\.ts/,
      });
      expect(activeBtn.getAttribute("aria-current")).toBe("true");
    });
  });

  test("ChangesPanel handles binary file degradation", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("changes");
    });

    const diffTaskSpy = vi.spyOn(api, "diffTask").mockResolvedValueOnce([
      {
        path: "assets/logo.png",
        change: "modified",
        additions: 0,
        deletions: 0,
        binary: true,
      },
    ]);
    const diffFileSpy = vi.spyOn(api, "diffFile").mockResolvedValueOnce({
      path: "assets/logo.png",
      oldText: null,
      newText: null,
      unified: "",
      binary: true,
    });

    renderWithUi(<ChangesPanel />);

    await screen.findByText(/二进制文件，暂不支持文本 Diff 预览/);
    expect(diffTaskSpy).toHaveBeenCalled();
    expect(diffFileSpy).toHaveBeenCalled();
  });

  test("ChangesPanel auto-refreshes with 1s throttle on fileChanged/turnCompleted and lists turn scopes", async () => {
    const created = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      model: "mock-fast",
      mode: "default",
      effort: "medium",
      approvalPolicy: "ask",
      useWorktree: false,
      title: "Changes 实时刷新验证",
      initialPrompt: [],
    });
    useTasksStore.getState().upsert(created);

    act(() => {
      useUiStore.getState().selectTask(created.id);
      useUiStore.getState().openRightPanel("changes");
    });

    renderWithUi(<ChangesPanel />);
    await screen.findByText("暂无文件改动");

    await api.taskPrompt(created.id, [{ text: { text: "/mock tool-heavy" } }]);

    await waitFor(
      () => {
        const list = screen.getByRole("list", { name: "改动文件列表" });
        expect(within(list).getAllByRole("listitem")).toHaveLength(3);
      },
      { timeout: 10_000 },
    );

    const scopeSelect = screen.getByRole("combobox", { name: "改动范围" });
    expect(scopeSelect.textContent).toContain("整个任务");
  });

  test("FilesPanel previews text, degrades binary, and reports invalid_path", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore
        .getState()
        .openRightPanel("files", { path: "src/auth/login.ts" });
    });

    renderWithUi(<FilesPanel />);
    await waitFor(() => {
      expect(
        document.querySelector(".code-viewer .cm-content")?.textContent,
      ).toContain("verifyOtpChallenge");
    });

    act(() => {
      useUiStore
        .getState()
        .openRightPanel("files", { path: "assets/logo.png" });
    });
    await screen.findByText(/二进制文件（2\.0 KB），不支持文本预览/);

    act(() => {
      useUiStore.getState().openRightPanel("files", { path: "../secret.txt" });
    });
    await screen.findByText(/无法读取文件/);
  });

  test("FilesPanel keeps the leaf visible and passes the full path to both file open targets", async () => {
    const path = "交付资料/审计调整/数据库迁移/1207/46_update_审计调整.sql";
    const open = vi.spyOn(api, "taskOpenFile").mockResolvedValue();
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("files", { path });
    });
    renderWithUi(<FilesPanel />);
    const leaf = await screen.findByText("46_update_审计调整.sql", {
      selector: ".files-breadcrumb-leaf",
    });
    expect(leaf.closest("nav")?.title).toBe(path);
    expect(leaf.closest("nav")?.textContent).toContain("…");
    fireEvent.click(screen.getByRole("button", { name: "在编辑器打开" }));
    fireEvent.click(screen.getByRole("button", { name: "在资源管理器中打开" }));
    expect(open).toHaveBeenNthCalledWith(1, "task-idle-unread", path, "editor");
    expect(open).toHaveBeenNthCalledWith(
      2,
      "task-idle-unread",
      path,
      "explorer",
    );
  });

  test("PlanPanel shows empty state and updates from tool-heavy plan events", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
    });

    const { rerender } = renderWithUi(<PlanPanel />);
    expect(await screen.findByText("本任务还没有计划")).toBeTruthy();

    const created = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      model: "mock-fast",
      mode: "default",
      effort: "medium",
      approvalPolicy: "ask",
      useWorktree: false,
      title: "tool-heavy 计划测试",
      initialPrompt: [],
    });
    useTasksStore.getState().upsert(created);

    act(() => {
      useUiStore.getState().selectTask(created.id);
    });
    rerender(
      <TooltipProvider>
        <PlanPanel />
      </TooltipProvider>,
    );

    await api.taskPrompt(created.id, [{ text: { text: "/mock tool-heavy" } }]);

    await waitFor(
      () => {
        expect(screen.getByText("已完成 4 / 4")).toBeTruthy();
        expect(
          screen.getByText("排查登录入口、类型定义与现有测试"),
        ).toBeTruthy();
      },
      { timeout: 10_000 },
    );
  });

  test("InfoPanel displays provider, model, session id, cwd, token totals and raw log actions", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
    });

    renderWithUi(<InfoPanel />);

    expect(await screen.findByText("agy-session-seed-1")).toBeTruthy();
    expect(screen.getByText("gemini-4-neon")).toBeTruthy();
    expect(screen.getByText("41,482")).toBeTruthy();
    expect(screen.getByText("412")).toBeTruthy();
    expect(
      screen.getByText(
        "C:\\Users\\demo\\AppData\\Roaming\\Braid\\logs\\raw\\task-idle-unread.jsonl",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制路径" })).toBeTruthy();
    const openLogsSpy = vi
      .spyOn(api, "diagnosticsOpenDir")
      .mockResolvedValueOnce();
    const locateBtn = screen.getByRole("button", {
      name: "在资源管理器中定位",
    });
    expect(locateBtn).toBeTruthy();
    fireEvent.click(locateBtn);
    await waitFor(() => {
      expect(openLogsSpy).toHaveBeenCalledWith("logs");
    });
  });

  test("InfoPanel displays live context and lastUsage tokens mid-turn without double counting on turnCompleted", async () => {
    let listener: Parameters<BraidApi["onTaskEvent"]>[0] | undefined;
    vi.spyOn(api, "onTaskEvent").mockImplementation((cb) => {
      listener = cb;
      return () => {};
    });
    vi.spyOn(api, "taskEvents").mockResolvedValueOnce([]);
    vi.spyOn(api, "diagnosticsRawLog").mockResolvedValueOnce(
      "C:\\logs\\live-codex.jsonl",
    );

    const liveTask: Task = {
      id: "task-live-codex",
      workspaceId: "ws-braid",
      title: "实时 Token 验证",
      provider: "codex",
      model: "gpt-5.4",
      mode: "default",
      effort: "medium",
      approvalPolicy: "ask",
      status: "running",
      unread: false,
      cwd: "D:\\proj\\Braid",
      worktree: null,
      providerSessionId: "codex-live-1",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastEventSeq: 0,
    };
    useTasksStore.getState().upsert(liveTask);
    act(() => {
      useUiStore.getState().selectTask(liveTask.id);
    });

    renderWithUi(<InfoPanel />);
    await screen.findByText("codex-live-1");

    const emit = (seq: number, event: TaskEvent, turnId = "turn-1") => {
      const env: TaskEventEnvelope = {
        taskId: liveTask.id,
        seq,
        ts: Date.now(),
        turnId,
        event,
      };
      act(() => {
        listener?.(env);
      });
    };

    emit(1, {
      type: "turnStarted",
      turnId: "turn-1",
      content: [{ text: { text: "实现实时统计" } }],
    });
    emit(2, {
      type: "contextUpdated",
      usedTokens: 13_736,
      contextWindow: 475_000,
      instructionsTokens: null,
      lastUsage: {
        input: 13_619,
        output: 117,
        cached: 9_600,
        reasoning: 42,
      },
    });

    expect(screen.getByText("13.7K / 475K")).toBeTruthy();
    expect(screen.getByText("3%")).toBeTruthy();
    expect(screen.getByText("实时")).toBeTruthy();
    expect(screen.getByText("13,619")).toBeTruthy();
    expect(screen.getByText("117")).toBeTruthy();
    expect(screen.getByText("9,600")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
    expect(screen.getByText("13,736")).toBeTruthy();

    emit(3, {
      type: "turnCompleted",
      turnId: "turn-1",
      stopReason: "endTurn",
      usage: {
        input: 14_000,
        output: 250,
        cached: 9_800,
        reasoning: 60,
      },
      durationMs: 3200,
    });

    expect(screen.queryByText("实时")).toBeNull();
    expect(screen.getByText("14,000")).toBeTruthy();
    expect(screen.getByText("250")).toBeTruthy();
    expect(screen.getByText("9,800")).toBeTruthy();
    expect(screen.getByText("60")).toBeTruthy();
    expect(screen.getByText("14,250")).toBeTruthy();
    const turnsLabel = screen.getByText("完成轮次");
    expect(turnsLabel.parentElement?.textContent).toContain("1");
  });

  test("InfoPanel displays agy 512K calibrated live context without lastUsage and increments turns on null-usage turnCompleted", async () => {
    let listener: Parameters<BraidApi["onTaskEvent"]>[0] | undefined;
    vi.spyOn(api, "onTaskEvent").mockImplementation((cb) => {
      listener = cb;
      return () => {};
    });
    vi.spyOn(api, "taskEvents").mockResolvedValueOnce([]);
    vi.spyOn(api, "diagnosticsRawLog").mockResolvedValueOnce(
      "C:\\logs\\live-agy.jsonl",
    );

    const agyTask: Task = {
      id: "task-live-agy",
      workspaceId: "ws-braid",
      title: "agy 512K 实时验证",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: null,
      approvalPolicy: "ask",
      status: "running",
      unread: false,
      cwd: "D:\\proj\\Braid",
      worktree: null,
      providerSessionId: "agy-live-1",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastEventSeq: 0,
    };
    useTasksStore.getState().upsert(agyTask);
    act(() => {
      useUiStore.getState().selectTask(agyTask.id);
    });

    renderWithUi(<InfoPanel />);
    await screen.findByText("agy-live-1");

    const emit = (seq: number, event: TaskEvent, turnId = "turn-agy-1") => {
      const env: TaskEventEnvelope = {
        taskId: agyTask.id,
        seq,
        ts: Date.now(),
        turnId,
        event,
      };
      act(() => {
        listener?.(env);
      });
    };

    emit(1, {
      type: "turnStarted",
      turnId: "turn-agy-1",
      content: [{ text: { text: "分析上下文窗口" } }],
    });
    emit(2, {
      type: "contextUpdated",
      usedTokens: 16_400,
      contextWindow: 1_048_576,
      instructionsTokens: null,
      lastUsage: null,
    });

    expect(screen.getByText("16.4K / 512K")).toBeTruthy();
    expect(screen.getByText("3%")).toBeTruthy();
    expect(screen.getByText("实时")).toBeTruthy();
    expect(screen.getByText("输入 (上下文)")).toBeTruthy();
    expect(screen.getAllByText("16,400").length).toBeGreaterThanOrEqual(2);

    emit(3, {
      type: "turnCompleted",
      turnId: "turn-agy-1",
      stopReason: "endTurn",
      usage: null,
      durationMs: 2100,
    });

    expect(screen.queryByText("实时")).toBeNull();
    expect(screen.getByText("16.4K / 512K")).toBeTruthy();
    const turnsLabel = screen.getByText("完成轮次");
    expect(turnsLabel.parentElement?.textContent).toContain("1");
  });

  test("ChangesPanel reads defaultDiffMode from settings, persists toggles, and restores after remount", async () => {
    await useSettingsStore.getState().save({ defaultDiffMode: "split" });
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("changes");
    });

    const first = renderWithUi(<ChangesPanel />);
    await waitFor(() => {
      expect(
        document.querySelector(".diff-viewer")?.getAttribute("data-mode"),
      ).toBe("split");
    });

    fireEvent.click(screen.getByRole("button", { name: "统一" }));
    await waitFor(async () => {
      expect(
        document.querySelector(".diff-viewer")?.getAttribute("data-mode"),
      ).toBe("unified");
      expect(useSettingsStore.getState().settings.defaultDiffMode).toBe(
        "unified",
      );
      expect((await api.settingsGet()).defaultDiffMode).toBe("unified");
    });

    fireEvent.click(screen.getByRole("button", { name: "并排" }));
    await waitFor(() => {
      expect(useSettingsStore.getState().settings.defaultDiffMode).toBe(
        "split",
      );
    });
    first.unmount();

    renderWithUi(<ChangesPanel />);
    await waitFor(() => {
      expect(
        document.querySelector(".diff-viewer")?.getAttribute("data-mode"),
      ).toBe("split");
    });
  });
});
