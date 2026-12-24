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
import { useReviewCommentsStore } from "../../stores/review-comments";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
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
  useReviewCommentsStore.setState({ byTask: {} });
  useReviewCommentsStore.persist.clearStorage();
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
    expect(await screen.findByRole("button", { name: "Setup" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /#42/ })).toBeTruthy();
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
    await screen.findByText(/仅支持预览工作区/);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    fireEvent.click(screen.getByRole("button", { name: "复制路径" }));
    expect(writeText).toHaveBeenCalledWith("../secret.txt");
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
    expect(screen.getByText("1.5.27")).toBeTruthy();
    expect(screen.getByText(/已检测能力 · 恢复会话.*图片/)).toBeTruthy();
    expect(screen.getByText("思考强度")).toBeTruthy();
    expect(screen.getAllByText("偏好 / 未验证").length).toBe(3);
    expect(screen.queryByText("已确认")).toBeNull();
    expect(screen.queryByText(/最近会话记录/)).toBeNull();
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

  test("InfoPanel distinguishes confirmed config, unverified preferences, degraded warnings, and bilingual switching", async () => {
    const taskId = "task-idle-unread";
    const original = useTasksStore
      .getState()
      .tasks.find((task) => task.id === taskId);
    if (!original) throw new Error("missing seed");
    const task: Task = {
      ...original,
      provider: "opencode",
      effort: "medium",
      model: "preferred",
      mode: "build",
      providerSessionId: "oc-1",
    };
    useTasksStore.getState().upsert(task);
    useUiStore.getState().selectTask(taskId);

    const started: TaskEvent = {
      type: "sessionStarted",
      providerSessionId: "oc-1",
      models: [],
      modes: [],
      currentModel: "fallback",
      currentMode: "build",
    };
    const env = (seq: number, event: TaskEvent): TaskEventEnvelope => ({
      taskId,
      seq,
      event,
      ts: Date.now(),
      turnId: null,
    });
    let listener: Parameters<BraidApi["onTaskEvent"]>[0] | undefined;
    vi.spyOn(api, "onTaskEvent").mockImplementation((cb) => {
      listener = cb;
      return () => {};
    });
    vi.spyOn(api, "taskEvents").mockResolvedValueOnce([
      env(1, started),
      env(2, {
        type: "notice",
        level: "warning",
        message:
          "设置 OpenCode 模型 `preferred` 失败，已保持默认模型：Unknown model",
      }),
      env(3, {
        type: "notice",
        level: "warning",
        message:
          "设置 OpenCode 模式 `review` 失败，已保持默认模式：Unknown mode",
      }),
      env(4, {
        type: "notice",
        level: "info",
        message: "OpenCode · effort medium → high",
      }),
    ]);
    const settings = useSettingsStore.getState().settings;
    renderWithUi(<InfoPanel />);
    try {
      expect(await screen.findByText("fallback")).toBeTruthy();
      expect(screen.getByText(/任务偏好 · preferred/)).toBeTruthy();
      // Both model and mode have active degradation warnings so neither claims Confirmed yet.
      expect(screen.queryByText("已确认")).toBeNull();
      expect(screen.getAllByText("降级告警").length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText("已映射")).toBeTruthy();
      expect(screen.getByText("中")).toBeTruthy();
      expect(
        screen.getByText(/最近一次映射 · OpenCode · effort medium → high/),
      ).toBeTruthy();
      expect(screen.getByText(/OpenCode 未能设置模型/)).toBeTruthy();
      expect(screen.getByText(/OpenCode 未能设置模式/)).toBeTruthy();

      act(() =>
        useSettingsStore.setState({ settings: { ...settings, locale: "en" } }),
      );
      expect(screen.getByText("Effective Configuration")).toBeTruthy();
      expect(screen.getByText("Reasoning Effort")).toBeTruthy();
      expect(screen.queryByText("Confirmed")).toBeNull();
      expect(screen.getAllByText("Degraded").length).toBe(2);
      expect(screen.getByText("Mapped")).toBeTruthy();
      expect(
        screen.getByText(/OpenCode could not apply Model .*Unknown model/),
      ).toBeTruthy();
      expect(
        screen.getByText(/OpenCode could not apply Mode .*Unknown mode/),
      ).toBeTruthy();

      // Mode confirmation clears only the mode warning, flipping Mode to Confirmed while Model stays Degraded.
      act(() => listener?.(env(5, { type: "modeChanged", mode: "plan" })));
      expect(screen.getByText("plan")).toBeTruthy();
      expect(screen.getByText(/Task preference · build/)).toBeTruthy();
      expect(screen.queryByText(/Unknown mode\b/)).toBeNull();
      expect(screen.getByText(/Unknown model/)).toBeTruthy();
      expect(screen.getAllByText("Confirmed").length).toBe(1);
      expect(screen.getAllByText("Degraded").length).toBe(1);

      // Model confirmation clears the model warning and stale effort mapping, flipping Model to Confirmed.
      act(() => listener?.(env(6, { type: "modelChanged", model: "updated" })));
      expect(screen.getByText("updated")).toBeTruthy();
      expect(screen.queryByText(/Unknown model/)).toBeNull();
      expect(screen.queryByText(/Last mapping/)).toBeNull();
      expect(screen.getAllByText("Confirmed").length).toBe(2);
      expect(screen.getByText("Preference / Unverified")).toBeTruthy();

      // Session restart clears prior mismatch and warnings.
      act(() => listener?.(env(7, { ...started, currentModel: "preferred" })));
      expect(screen.queryByText(/Task preference/)).toBeNull();
      expect(screen.getAllByText("Confirmed").length).toBe(2);
    } finally {
      act(() => useSettingsStore.setState({ settings }));
    }
  });

  test("InfoPanel shows Claude budget mapping, agy deferred reset, generic ACP warnings, and disconnected honesty", async () => {
    const taskId = "task-idle-unread";
    const original = useTasksStore
      .getState()
      .tasks.find((task) => task.id === taskId);
    if (!original) throw new Error("missing seed");
    const baseTask: Task = {
      ...original,
      provider: "claude",
      effort: "high",
      model: "claude-sonnet-4-5",
      mode: "default",
      status: "idle",
      providerSessionId: "cl-1",
    };
    useTasksStore.getState().upsert(baseTask);
    useUiStore.getState().selectTask(taskId);

    const env = (seq: number, event: TaskEvent): TaskEventEnvelope => ({
      taskId,
      seq,
      event,
      ts: Date.now(),
      turnId: null,
    });
    let listener: Parameters<BraidApi["onTaskEvent"]>[0] | undefined;
    vi.spyOn(api, "onTaskEvent").mockImplementation((cb) => {
      listener = cb;
      return () => {};
    });
    vi.spyOn(api, "taskEvents").mockResolvedValueOnce([
      env(1, {
        type: "sessionStarted",
        providerSessionId: "cl-1",
        models: [],
        modes: [],
        currentModel: "claude-sonnet-4-5",
        currentMode: "default",
      }),
      env(2, {
        type: "notice",
        level: "info",
        message: "Claude Code · effort high → max_thinking_tokens=20000",
      }),
    ]);

    const settings = useSettingsStore.getState().settings;
    renderWithUi(<InfoPanel />);
    try {
      expect(await screen.findByText(/max_thinking_tokens=20000/)).toBeTruthy();
      expect(screen.getAllByText("已确认").length).toBe(2);
      expect(screen.getByText("已映射")).toBeTruthy();

      // Clearing Claude effort emits max_thinking_tokens=null reset mapping.
      act(() => {
        useTasksStore.getState().upsert({ ...baseTask, effort: null });
        listener?.(
          env(3, {
            type: "notice",
            level: "info",
            message: "Claude Code · effort default → max_thinking_tokens=null",
          }),
        );
      });
      expect(screen.getByText(/max_thinking_tokens=null/)).toBeTruthy();

      // Rejected live effort switch shows a prominent warning beside Effort.
      act(() => {
        useTasksStore.getState().upsert({ ...baseTask, effort: "high" });
        listener?.(
          env(4, {
            type: "notice",
            level: "warning",
            message:
              "设置 Claude Code 思考强度 `max` 失败，已保持当前强度：budget rejected",
          }),
        );
      });
      expect(
        screen.getByText(
          /Claude Code 未能设置思考强度「max」。budget rejected/,
        ),
      ).toBeTruthy();

      // Value-less generic ACP warning and unmatched control request warning both localize cleanly.
      act(() =>
        listener?.(
          env(5, {
            type: "notice",
            level: "warning",
            message: "设置 Kimi Code 思考强度失败，已保持当前强度：unsupported",
          }),
        ),
      );
      expect(
        screen.getByText(/Kimi Code 未能设置思考强度。unsupported/),
      ).toBeTruthy();

      act(() =>
        listener?.(
          env(6, {
            type: "notice",
            level: "warning",
            message: "Claude Code 控制请求异常：gateway timeout",
          }),
        ),
      );
      expect(
        screen.getByText(/Claude Code 控制请求返回错误：gateway timeout/),
      ).toBeTruthy();

      // agy clamped effort mapping (`medium -> high`) and deferred reset (`default -> unchanged`).
      act(() => {
        useTasksStore.getState().upsert({
          ...baseTask,
          provider: "agy",
          effort: "medium",
        });
        listener?.(
          env(7, {
            type: "notice",
            level: "info",
            message: "agy · effort medium → high",
          }),
        );
      });
      expect(
        screen.getByText(/最近一次映射 · agy · effort medium → high/),
      ).toBeTruthy();

      act(() => {
        useTasksStore.getState().upsert({
          ...baseTask,
          provider: "agy",
          effort: null,
        });
        listener?.(
          env(8, {
            type: "notice",
            level: "warning",
            message: "agy · effort default → unchanged",
          }),
        );
      });
      expect(
        screen.getByText(/当前 agy 会话不支持实时重置，原档位保持不变/),
      ).toBeTruthy();

      act(() =>
        useSettingsStore.setState({ settings: { ...settings, locale: "en" } }),
      );
      expect(
        screen.getByText(
          /this agy session cannot reset its live level; the current level remains unchanged/,
        ),
      ).toBeTruthy();
      expect(
        screen.getByText(
          /Claude Code control request returned an error: gateway timeout/,
        ),
      ).toBeTruthy();

      // Disconnected session must never claim Confirmed and never guess capabilities if provider not ready.
      const prevProviders = useProvidersStore.getState().providers;
      act(() => {
        useTasksStore.getState().upsert({
          ...baseTask,
          provider: "agy",
          effort: "high",
          model: "gemini-4-neon",
          status: "disconnected",
        });
        useProvidersStore.setState({
          providers: prevProviders.map((p) =>
            p.id === "agy" ? { ...p, status: "notLoggedIn" } : p,
          ),
        });
      });
      expect(screen.queryByText("Confirmed")).toBeNull();
      expect(screen.getAllByText("Preference / Unverified").length).toBe(3);
      expect(
        screen.getByText(/Last session record · claude-sonnet-4-5/),
      ).toBeTruthy();
      expect(screen.queryByText(/Detected capabilities/)).toBeNull();

      act(() => useProvidersStore.setState({ providers: prevProviders }));
    } finally {
      act(() => useSettingsStore.setState({ settings }));
    }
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

  test("FR-DIF-06: ChangesPanel degrades cleanly for non-Git tasks, shows banner & unified diff, and disables revert", async () => {
    const nonGitWsId = "ws-nongit-panel";
    const nonGitTaskId = "task-nongit-panel";
    const prevWorkspaces = useWorkspacesStore.getState().workspaces;
    const prevTasks = useTasksStore.getState().tasks;

    const nonGitTask: Task = {
      id: nonGitTaskId,
      workspaceId: nonGitWsId,
      title: "非 Git 文档整理任务",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "medium",
      approvalPolicy: "ask",
      status: "idle",
      unread: false,
      cwd: "D:\\普通目录\\文档",
      worktree: null,
      providerSessionId: null,
      diffStats: { files: 2, additions: 3, deletions: 1 },
      pinned: false,
      archived: false,
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
      lastEventSeq: 2,
    };

    useWorkspacesStore.setState({
      workspaces: [
        ...prevWorkspaces,
        {
          id: nonGitWsId,
          name: "普通文档目录",
          path: "D:\\普通目录\\文档",
          isGit: false,
          defaultProvider: "agy",
          pinned: false,
          archived: false,
          createdAt: Date.now() - 2000,
        },
      ],
    });
    useTasksStore.setState({ tasks: [...prevTasks, nonGitTask] });

    vi.spyOn(api, "diffTask").mockResolvedValue([
      {
        path: "notes/plan.md",
        change: "modified",
        additions: 2,
        deletions: 1,
        binary: false,
      },
      {
        path: "notes/summary.txt",
        change: "added",
        additions: 0,
        deletions: 0,
        binary: false,
      },
    ]);
    vi.spyOn(api, "diffFile").mockImplementation(async (_tid, filePath) => {
      if (filePath === "notes/plan.md") {
        return {
          path: "notes/plan.md",
          oldText: null,
          newText: null,
          unified:
            "--- a/notes/plan.md\n+++ b/notes/plan.md\n@@ -1,2 +1,3 @@\n # 计划\n-旧条目\n+新条目 1\n+新条目 2\n",
          binary: false,
        };
      }
      return {
        path: filePath,
        oldText: null,
        newText: null,
        unified: "",
        binary: false,
      };
    });
    const openFileSpy = vi
      .spyOn(api, "taskOpenFile")
      .mockResolvedValue(undefined);

    try {
      act(() => {
        useUiStore.getState().selectTask(nonGitTaskId);
        useUiStore.getState().openRightPanel("changes");
      });

      renderWithUi(<ChangesPanel />);

      // 1. Degraded non-Git banner is visible.
      expect(
        await screen.findByText(
          "非 Git 目录 · 仅展示 Agent 上报的文件改动（不支持按文件回滚）",
        ),
      ).toBeTruthy();

      // 2. Both Agent-reported files render, and revert buttons are disabled with non-Git tooltip.
      const list = await screen.findByRole("list", { name: "改动文件列表" });
      expect(within(list).getAllByRole("listitem")).toHaveLength(2);
      const revertBtns = within(list).getAllByRole<HTMLButtonElement>(
        "button",
        { name: /回滚此文件（非 Git 目录不支持按文件回滚）/ },
      );
      expect(revertBtns).toHaveLength(2);
      for (const btn of revertBtns) {
        expect(btn.disabled).toBe(true);
      }

      // 3. First file shows UnifiedDiffPreview rendered from Agent-reported unified_diff.
      const preview = await screen.findByRole("region", {
        name: "Unified Diff 预览",
      });
      expect(preview.textContent).toContain("+新条目 1");
      expect(preview.textContent).toContain("-旧条目");

      // 4. Second file with empty unified diff shows graceful fallback + external open action.
      fireEvent.click(
        within(list).getByRole("button", { name: /notes\/summary\.txt/ }),
      );
      expect(
        await screen.findByText(
          "Agent 未上报逐行差异，可点击在外部编辑器中查看",
        ),
      ).toBeTruthy();
      fireEvent.click(
        screen.getByRole("button", { name: "在外部编辑器中查看" }),
      );
      expect(openFileSpy).toHaveBeenCalledWith(
        nonGitTaskId,
        "notes/summary.txt",
        "editor",
      );
    } finally {
      useWorkspacesStore.setState({ workspaces: prevWorkspaces });
      useTasksStore.setState({ tasks: prevTasks });
    }
  });

  test("WP-100: ChangesPanel supports adding, editing, deleting inline diff comments and shows file badges", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("changes");
    });

    renderWithUi(<ChangesPanel />);

    const fileList = await screen.findByRole("list", { name: "改动文件列表" });
    await waitFor(() => {
      expect(
        document.querySelector(".diff-viewer .cm-review-trigger"),
      ).toBeTruthy();
    });

    // Click line 2 trigger -> opens InlineCommentBar; Esc cancels cleanly
    fireEvent.click(
      screen.getByRole("button", { name: "批注第 2 行", hidden: true }),
    );
    const commentBox = await screen.findByRole("textbox", {
      name: "行内批注内容",
    });
    expect(
      document.querySelector(".inline-comment-location")?.textContent,
    ).toContain("src/auth/otp.ts:L2");
    fireEvent.keyDown(commentBox, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "行内批注内容" })).toBeNull();

    // Reopen and save with Ctrl+Enter
    fireEvent.click(
      screen.getByRole("button", { name: "批注第 2 行", hidden: true }),
    );
    const input = await screen.findByRole("textbox", { name: "行内批注内容" });
    fireEvent.change(input, { target: { value: "使用常量定义 TTL" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(screen.getByText("使用常量定义 TTL")).toBeTruthy();
      expect(
        within(fileList).getByText("1", {
          selector: ".changes-comment-badge span",
        }),
      ).toBeTruthy();
    });

    // Switch to split mode and add a comment on the old side
    fireEvent.click(screen.getByRole("button", { name: "并排" }));
    await waitFor(() => {
      expect(
        document.querySelectorAll(".diff-viewer .cm-mergeViewEditor").length,
      ).toBe(2);
    });
    const leftEditor = document.querySelectorAll(
      ".diff-viewer .cm-mergeViewEditor",
    )[0];
    const oldLine1 = leftEditor.querySelector<HTMLButtonElement>(
      '.cm-review-trigger[data-line="1"]',
    );
    expect(oldLine1).toBeTruthy();
    fireEvent.click(oldLine1 as HTMLButtonElement);
    const oldInput = await screen.findByRole("textbox", {
      name: "行内批注内容",
    });
    fireEvent.change(oldInput, { target: { value: "保留旧注释说明" } });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));

    await waitFor(() => {
      expect(screen.getByText("保留旧注释说明")).toBeTruthy();
      expect(screen.getByText("本文件批注 (2)")).toBeTruthy();
    });

    // Edit the first comment in FileCommentsList
    const editButtons = screen.getAllByRole("button", { name: "编辑此批注" });
    fireEvent.click(editButtons[0]);
    const editInput = await screen.findByRole("textbox", {
      name: "行内批注内容",
    });
    fireEvent.change(editInput, { target: { value: "改为读取环境变量 TTL" } });
    fireEvent.click(screen.getByRole("button", { name: "更新批注" }));

    await waitFor(() => {
      expect(screen.getByText("改为读取环境变量 TTL")).toBeTruthy();
    });

    // Delete one comment
    const deleteButtons = screen.getAllByRole("button", { name: "删除此批注" });
    fireEvent.click(deleteButtons[0]);
    await waitFor(() => {
      expect(screen.getByText("本文件批注 (1)")).toBeTruthy();
    });
  });

  test("WP-100: FilesPanel supports adding, editing, deleting inline CodeViewer comments and picker badge", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore
        .getState()
        .openRightPanel("files", { path: "src/auth/login.ts" });
    });

    renderWithUi(<FilesPanel />);

    await waitFor(() => {
      expect(
        document.querySelector(".code-viewer .cm-review-trigger"),
      ).toBeTruthy();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "批注第 3 行", hidden: true }),
    );
    const input = await screen.findByRole("textbox", { name: "行内批注内容" });
    fireEvent.change(input, { target: { value: "补充空值校验" } });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));

    await waitFor(() => {
      expect(screen.getByText("补充空值校验")).toBeTruthy();
      expect(screen.getByText("本文件批注 (1)")).toBeTruthy();
    });

    // Open browse picker and verify comment badge is shown next to src/auth/login.ts
    fireEvent.click(screen.getByRole("button", { name: "浏览" }));
    const pickerList = await screen.findByRole("list", {
      name: "工作区文件列表",
    });
    const loginItem = within(pickerList).getByRole("button", {
      name: /src\/auth\/login\.ts/,
    });
    expect(within(loginItem).getByText("1")).toBeTruthy();

    // Return to preview, edit, and delete comment
    fireEvent.click(screen.getByRole("button", { name: "返回预览" }));
    fireEvent.click(await screen.findByRole("button", { name: "编辑此批注" }));
    const editBox = await screen.findByRole("textbox", {
      name: "行内批注内容",
    });
    fireEvent.change(editBox, { target: { value: "补充空值与过期时间校验" } });
    fireEvent.click(screen.getByRole("button", { name: "更新批注" }));
    await waitFor(() => {
      expect(screen.getByText("补充空值与过期时间校验")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "删除此批注" }));
    await waitFor(() => {
      expect(screen.queryByText("本文件批注 (1)")).toBeNull();
    });
  });

  test("FilesPanel renders Markdown files with preview/source toggle and relative link navigation", async () => {
    const mdText = [
      "# 慢 SQL 治理方案",
      "",
      "| 属性 | 内容 |",
      "| --- | --- |",
      "| 实例 | `192.168.10.209:3306` |",
      "",
      "参考 [配套脚本](./02_index.md)。",
    ].join("\n");
    const otherMdText = "## 配套索引脚本\n\n已就绪。";
    const fileRead = vi
      .spyOn(api, "fileRead")
      .mockImplementation(async (_taskId, path) => {
        if (path === "docs/04_plan.md") {
          return {
            path,
            size: mdText.length,
            binary: false,
            text: mdText,
          };
        }
        if (path === "docs/02_index.md") {
          return {
            path,
            size: otherMdText.length,
            binary: false,
            text: otherMdText,
          };
        }
        return { path, size: 10, binary: false, text: "plain text" };
      });

    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore
        .getState()
        .openRightPanel("files", { path: "docs/04_plan.md" });
    });

    renderWithUi(<FilesPanel />);

    // Defaults to rendered Markdown preview (heading + GFM table, no CodeViewer).
    expect(
      await screen.findByRole("heading", { name: "慢 SQL 治理方案" }),
    ).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
    expect(document.querySelector(".code-viewer")).toBeNull();

    const previewBtn = screen.getByRole("button", { name: "渲染" });
    const sourceBtn = screen.getByRole("button", { name: "源码" });
    expect(previewBtn.getAttribute("aria-pressed")).toBe("true");
    expect(sourceBtn.getAttribute("aria-pressed")).toBe("false");

    // Switching to source mounts CodeViewer with raw Markdown text.
    fireEvent.click(sourceBtn);
    await waitFor(() => {
      expect(
        document.querySelector(".code-viewer .cm-content")?.textContent,
      ).toContain("# 慢 SQL 治理方案");
    });
    expect(sourceBtn.getAttribute("aria-pressed")).toBe("true");

    // Switching back to preview restores rendered Markdown.
    fireEvent.click(previewBtn);
    expect(
      await screen.findByRole("heading", { name: "慢 SQL 治理方案" }),
    ).toBeTruthy();

    // Clicking a relative Markdown link resolves against the current folder and renders it.
    fireEvent.click(screen.getByRole("button", { name: "配套脚本" }));
    expect(
      await screen.findByRole("heading", { name: "配套索引脚本" }),
    ).toBeTruthy();
    expect(fileRead).toHaveBeenCalledWith(
      "task-idle-unread",
      "docs/02_index.md",
    );
  });

  test("FilesPanel auto-resolves unique bare filenames in subdirectories and lists multiple matches", async () => {
    const sqlText = "SELECT 1 AS jiulong_ok;";
    const openSpy = vi.spyOn(api, "taskOpenFile").mockResolvedValue();
    vi.spyOn(api, "workspaceSearchFiles").mockImplementation(
      async (_wsId, query) => {
        if (query === "V1.0.0.20261214_1__JiulongAuditFullInit.sql") {
          return ["sql/V1.0.0.20261214_1__JiulongAuditFullInit.sql"];
        }
        if (query === "index.ts") {
          return ["src/a/index.ts", "src/b/index.ts"];
        }
        return [];
      },
    );
    vi.spyOn(api, "fileRead").mockImplementation(async (_taskId, path) => {
      if (path === "sql/V1.0.0.20261214_1__JiulongAuditFullInit.sql") {
        return { path, size: sqlText.length, binary: false, text: sqlText };
      }
      if (path === "src/b/index.ts") {
        return {
          path,
          size: 20,
          binary: false,
          text: "export const b = 2;",
        };
      }
      throw { code: "not_found", message: `File '${path}' not found` };
    });

    // 1. Unique bare filename auto-redirects to sql/... and updates editor target.
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("files", {
        path: "V1.0.0.20261214_1__JiulongAuditFullInit.sql",
      });
    });

    renderWithUi(<FilesPanel />);
    await waitFor(() => {
      expect(
        document.querySelector(".code-viewer .cm-content")?.textContent,
      ).toContain("SELECT 1 AS jiulong_ok;");
    });
    fireEvent.click(screen.getByRole("button", { name: "在编辑器打开" }));
    expect(openSpy).toHaveBeenCalledWith(
      "task-idle-unread",
      "sql/V1.0.0.20261214_1__JiulongAuditFullInit.sql",
      "editor",
    );

    // 2. Multiple matching subdirectories present clickable candidates.
    act(() => {
      useUiStore.getState().openRightPanel("files", { path: "index.ts" });
    });
    const list = await screen.findByRole("list", { name: "同名候选文件列表" });
    expect(
      within(list).getByRole("button", { name: "src/a/index.ts" }),
    ).toBeTruthy();
    fireEvent.click(
      within(list).getByRole("button", { name: "src/b/index.ts" }),
    );
    await waitFor(() => {
      expect(
        document.querySelector(".code-viewer .cm-content")?.textContent,
      ).toContain("export const b = 2;");
    });
  });

  test("FilesPanel supports scratch tasks: resolves bare links to approved transcript artifacts, populates scratch file picker, and supports remote SSH scratch browsing", async () => {
    const prevTasks = useTasksStore.getState().tasks;
    const prevTranscripts = useTranscriptStore.getState().tasks;
    const scratchTaskId = "task-scratch-files-test";
    const remoteScratchTaskId = "task-scratch-ssh-files-test";
    const brainArtifactPath =
      "C:/Users/demo/.gemini/antigravity-cli/brain/conv-1/git-client-proposal.md";
    const proposalMd = "# Tine Git Client Proposal\n\n技术方案已就绪。";

    const baseTask = prevTasks[0];
    if (!baseTask) throw new Error("missing seed task");

    const scratchTask: Task = {
      ...baseTask,
      id: scratchTaskId,
      workspaceId: SCRATCH_WORKSPACE_ID,
      title: "Custom Git Management Tool Proposal",
      provider: "agy",
      cwd: "C:\\Users\\demo\\AppData\\Roaming\\Braid\\scratch",
      worktree: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
    };

    const remoteScratchTask: Task = {
      ...scratchTask,
      id: remoteScratchTaskId,
      title: "Remote Scratch Chat",
      provider: "ssh:host-1:codex",
      cwd: "/home/dev/.braid/scratch",
    };

    useTasksStore.getState().upsert(scratchTask);
    useTasksStore.getState().upsert(remoteScratchTask);
    const foldedScratch = applySequentialEvents(
      createTranscriptState(scratchTaskId),
      [
        {
          taskId: scratchTaskId,
          seq: 1,
          ts: 1,
          turnId: "turn-1",
          event: {
            type: "toolCallStarted",
            itemId: "tool-write-1",
            kind: "edit",
            title: "write_to_file",
            input: { TargetFile: brainArtifactPath },
            locations: [{ path: brainArtifactPath, line: null }],
          },
        },
        {
          taskId: scratchTaskId,
          seq: 2,
          ts: 2,
          turnId: "turn-1",
          event: {
            type: "toolCallUpdated",
            itemId: "tool-write-1",
            status: "completed",
            title: null,
            output: null,
            locations: null,
          },
        },
        {
          taskId: scratchTaskId,
          seq: 3,
          ts: 3,
          turnId: "turn-1",
          event: {
            type: "messageDelta",
            itemId: "msg-1",
            text: "技术方案已写好，见 [git-client-proposal.md](git-client-proposal.md)。",
          },
        },
        {
          taskId: scratchTaskId,
          seq: 4,
          ts: 4,
          turnId: "turn-1",
          event: {
            type: "messageDone",
            itemId: "msg-1",
          },
        },
      ],
    );
    useTranscriptStore.setState((state) => ({
      tasks: {
        ...state.tasks,
        [scratchTaskId]: {
          ...foldedScratch,
          loading: false,
          ready: true,
          error: null,
        },
      },
    }));

    const searchSpy = vi.spyOn(api, "workspaceSearchFiles");
    const fileReadSpy = vi
      .spyOn(api, "fileRead")
      .mockImplementation(async (_taskId, path) => {
        if (path === brainArtifactPath) {
          return {
            path,
            size: proposalMd.length,
            binary: false,
            text: proposalMd,
          };
        }
        throw { code: "not_found", message: `File '${path}' not found` };
      });
    const sshListSpy = vi.spyOn(api, "sshListDir").mockResolvedValue([
      {
        name: "remote-note.md",
        path: "/home/dev/.braid/scratch/remote-note.md",
        isDir: false,
      },
    ]);

    try {
      // 1. Bare filename clicked in a scratch chat auto-resolves to the approved artifact path.
      act(() => {
        useUiStore.getState().selectTask(scratchTaskId);
        useUiStore
          .getState()
          .openRightPanel("files", { path: "git-client-proposal.md" });
      });

      const { rerender } = renderWithUi(<FilesPanel />);
      expect(
        await screen.findByRole("heading", {
          name: "Tine Git Client Proposal",
        }),
      ).toBeTruthy();
      expect(fileReadSpy).toHaveBeenCalledWith(
        scratchTaskId,
        brainArtifactPath,
      );
      expect(searchSpy).not.toHaveBeenCalled();

      // 2. Clicking browse opens the scratch picker populated from transcript files.
      fireEvent.click(screen.getByRole("button", { name: "浏览" }));
      const pickerList = await screen.findByRole("list", {
        name: "工作区文件列表",
      });
      expect(
        within(pickerList).getByRole("button", {
          name: new RegExp(
            brainArtifactPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          ),
        }),
      ).toBeTruthy();

      // 3. Remote SSH scratch task uses sshListDir on its remote scratch cwd.
      act(() => {
        useUiStore.getState().selectTask(remoteScratchTaskId);
        useUiStore.getState().openRightPanel("files");
      });
      rerender(
        <TooltipProvider>
          <FilesPanel />
        </TooltipProvider>,
      );

      const remoteList = await screen.findByRole("list", {
        name: "远端工作区文件列表",
      });
      expect(
        within(remoteList).getByRole("button", { name: "remote-note.md" }),
      ).toBeTruthy();
      expect(remoteList.closest(".files-picker-scroll.ui-scroll")).toBeTruthy();
      expect(
        remoteList.closest("[data-radix-scroll-area-viewport]"),
      ).toBeTruthy();
      expect(sshListSpy).toHaveBeenCalledWith(
        "host-1",
        "/home/dev/.braid/scratch",
      );
    } finally {
      useTasksStore.setState({ tasks: prevTasks });
      useTranscriptStore.setState({ tasks: prevTranscripts });
    }
  });

  test("Right panel uses auto-hiding ScrollArea and unified auto-hiding scrollbars", async () => {
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().openRightPanel("files");
    });

    const { unmount } = renderWithUi(<FilesPanel />);
    const localPickerList = await screen.findByRole("list", {
      name: "工作区文件列表",
    });
    expect(
      localPickerList.closest(".files-picker-scroll.ui-scroll"),
    ).toBeTruthy();
    expect(
      localPickerList.closest("[data-radix-scroll-area-viewport]"),
    ).toBeTruthy();
    unmount();

    act(() => {
      useUiStore.getState().openRightPanel("changes");
    });
    renderWithUi(<ChangesPanel />);
    const changesList = await screen.findByRole("list", {
      name: "改动文件列表",
    });
    expect(changesList.closest(".changes-file-scroll.ui-scroll")).toBeTruthy();
    expect(
      changesList.closest("[data-radix-scroll-area-viewport]"),
    ).toBeTruthy();

    const readLocalText = async (relativePath: string) => {
      const fsModuleName = "node:fs";
      const fsMod = (await import(/* @vite-ignore */ fsModuleName)) as {
        readFileSync(url: URL, encoding: string): string;
      };
      return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
    };
    const [shellCss, uiCss, planCss, terminalCss] = await Promise.all([
      readLocalText("../../styles/shell.css"),
      readLocalText("../../styles/ui.css"),
      readLocalText("../plan/plan.css"),
      readLocalText("../terminal/terminal.css"),
    ]);

    expect(uiCss).toMatch(
      /\.ui-scroll-viewport::-webkit-scrollbar\s*\{[^}]*display:\s*none;/,
    );
    expect(shellCss).toMatch(
      /:where\(\.right-panel,\s*\.right-panel \*\)::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*transparent;/,
    );
    expect(shellCss).toMatch(
      /:where\(\.right-panel,\s*\.right-panel \*\):hover::-webkit-scrollbar-thumb/,
    );
    expect(planCss).toMatch(
      /\.plan-scroll\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;/,
    );
    expect(terminalCss).toMatch(
      /\.terminal-xterm \.xterm-viewport::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*transparent;/,
    );
  });

  test("FilesPanel displays cross-workspace / external scope banners, offers explicit one-time preview & external open on denied paths, and hard-blocks sensitive files", async () => {
    const otherWorkspaceFile = "D:/proj/Erow-ADT/db/V1.0.0__Strategy.sql";
    const externalFile = "D:/temp/notes.sql";
    const sensitiveFile = "C:/Users/alice/.ssh/id_rsa";

    const readSpy = vi
      .spyOn(api, "fileRead")
      .mockImplementation(async (_taskId, path) => {
        if (path === otherWorkspaceFile) {
          return {
            text: "SELECT 1 AS from_other_ws;",
            binary: false,
            size: 26,
            scope: "otherWorkspace",
            workspaceName: "Erow-ADT",
          };
        }
        if (path === sensitiveFile) {
          throw {
            code: "invalid_path",
            message:
              "出于安全限制，不允许预览敏感目录或凭据文件（sensitive_path）。",
          };
        }
        throw {
          code: "invalid_path",
          message: `Path escapes workspace: '${path}'`,
        };
      });
    const externalReadSpy = vi
      .spyOn(api, "fileReadExternal")
      .mockResolvedValue({
        text: "SELECT 2 AS from_explicit_external;",
        binary: false,
        size: 35,
        scope: "explicitExternal",
      });
    const openSpy = vi.spyOn(api, "taskOpenFile").mockResolvedValue();

    // 1. Cross-workspace file renders immediately with cross-project scope banner.
    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore
        .getState()
        .openRightPanel("files", { path: otherWorkspaceFile });
    });
    const { rerender } = renderWithUi(<FilesPanel />);
    expect(
      (await screen.findByTestId("files-scope-banner")).textContent,
    ).toContain("跨项目只读预览 · Erow-ADT");
    expect(readSpy).toHaveBeenCalledWith(
      "task-idle-unread",
      otherWorkspaceFile,
    );

    // 2. Unregistered, unmentioned file shows Layer 3 explicit preview & external open actions.
    act(() => {
      useUiStore.getState().openRightPanel("files", { path: externalFile });
    });
    rerender(
      <TooltipProvider>
        <FilesPanel />
      </TooltipProvider>,
    );
    const previewOnceBtn = await screen.findByRole("button", {
      name: "仅本次只读预览",
    });
    const openEditorBtn = screen.getAllByRole("button", {
      name: "在编辑器打开",
    })[1];
    fireEvent.click(openEditorBtn);
    expect(openSpy).toHaveBeenCalledWith(
      "task-idle-unread",
      externalFile,
      "editor",
      true,
    );

    fireEvent.click(previewOnceBtn);
    expect(
      (await screen.findByTestId("files-scope-banner")).textContent,
    ).toContain("工作区外只读预览");
    expect(externalReadSpy).toHaveBeenCalledWith(
      "task-idle-unread",
      externalFile,
    );

    // 3. Sensitive credential file shows hard security block WITHOUT "仅本次只读预览".
    act(() => {
      useUiStore.getState().openRightPanel("files", { path: sensitiveFile });
    });
    rerender(
      <TooltipProvider>
        <FilesPanel />
      </TooltipProvider>,
    );
    expect(
      await screen.findByText(/系统禁止预览敏感目录或凭据文件/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "仅本次只读预览" })).toBeNull();
  });

  test("FilesPanel displays root switcher and badges when workspace has additionalPaths", async () => {
    const prevWorkspaces = useWorkspacesStore.getState().workspaces;
    const targetWsId = "ws-braid";
    const extraDir = "D:\\shared\\common-docs";
    useWorkspacesStore.setState({
      workspaces: prevWorkspaces.map((ws) =>
        ws.id === targetWsId ? { ...ws, additionalPaths: [extraDir] } : ws,
      ),
    });

    const searchSpy = vi
      .spyOn(api, "workspaceSearchFiles")
      .mockResolvedValue([
        "src/app.tsx",
        "D:/shared/common-docs/guides/setup.md",
      ]);
    const readSpy = vi.spyOn(api, "fileRead").mockResolvedValue({
      text: "# Setup Guide\n",
      binary: false,
      size: 14,
      scope: "workspace",
    });

    try {
      act(() => {
        useUiStore.getState().selectTask("task-idle-unread");
        useUiStore.getState().openRightPanel("files");
      });

      renderWithUi(<FilesPanel />);

      const tablist = await screen.findByRole("tablist", {
        name: "切换项目目录",
      });
      expect(
        within(tablist).getByRole("tab", { name: "全部目录" }),
      ).toBeTruthy();
      expect(within(tablist).getByRole("tab", { name: "主目录" })).toBeTruthy();
      const extraTab = within(tablist).getByRole("tab", {
        name: "common-docs",
      });
      expect(extraTab).toBeTruthy();
      expect(searchSpy).toHaveBeenCalled();

      // Filtering to primary root hides additional-dir files.
      fireEvent.click(within(tablist).getByRole("tab", { name: "主目录" }));
      const list = screen.getByRole("list", { name: "工作区文件列表" });
      expect(within(list).getByText("src/app.tsx")).toBeTruthy();
      expect(within(list).queryByText("guides/setup.md")).toBeNull();

      // Filtering to additional root shows only its files, and clicking reads the full path.
      fireEvent.click(extraTab);
      expect(within(list).queryByText("src/app.tsx")).toBeNull();
      fireEvent.click(within(list).getByText("guides/setup.md"));
      await waitFor(() =>
        expect(readSpy).toHaveBeenCalledWith(
          "task-idle-unread",
          "D:/shared/common-docs/guides/setup.md",
        ),
      );
    } finally {
      useWorkspacesStore.setState({ workspaces: prevWorkspaces });
    }
  });
});
