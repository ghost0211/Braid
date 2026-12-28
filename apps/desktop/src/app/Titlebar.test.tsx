import type { Task } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../components/ui";
import {
  resetUpdaterAdapter,
  setUpdaterAdapter,
  useUpdaterStore,
} from "../features/updater";
import { api } from "../lib/ipc";
import { useApprovalsStore } from "../stores/approvals";
import { useQuestionsStore } from "../stores/questions";
import { useSettingsStore } from "../stores/settings";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { bindSelectionScope } from "./selection-scope";
import { Titlebar } from "./Titlebar";

const mockState = vi.hoisted(() => ({
  isTauri: false,
  maximized: false,
  resizeListeners: [] as Array<() => void>,
  unlistenCount: 0,
  minimize: vi.fn<() => Promise<void>>(),
  toggleMaximize: vi.fn<() => Promise<void>>(),
  close: vi.fn<() => Promise<void>>(),
  isMaximized: vi.fn<() => Promise<boolean>>(),
  onResized: vi.fn<(cb: () => void) => Promise<() => void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => mockState.isTauri,
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    minimize: mockState.minimize,
    toggleMaximize: mockState.toggleMaximize,
    close: mockState.close,
    isMaximized: mockState.isMaximized,
    onResized: mockState.onResized,
  }),
}));

vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  get isMockApi() {
    return !mockState.isTauri;
  },
}));

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    workspaceId: "ws-1",
    title: `Task ${id}`,
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "D:\\proj\\demo",
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastEventSeq: 0,
    ...overrides,
  };
}

function renderTitlebar() {
  return render(
    <TooltipProvider delayDuration={0}>
      <Titlebar />
    </TooltipProvider>,
  );
}

function openMenu(label: string) {
  const trigger = screen.getByRole("button", { name: label });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
}

beforeEach(() => {
  mockState.isTauri = false;
  mockState.maximized = false;
  mockState.resizeListeners = [];
  mockState.unlistenCount = 0;
  mockState.minimize.mockReset().mockResolvedValue(undefined);
  mockState.close.mockReset().mockResolvedValue(undefined);
  mockState.isMaximized
    .mockReset()
    .mockImplementation(async () => mockState.maximized);
  mockState.toggleMaximize.mockReset().mockImplementation(async () => {
    mockState.maximized = !mockState.maximized;
  });
  mockState.onResized.mockReset().mockImplementation(async (cb) => {
    mockState.resizeListeners.push(cb);
    return () => {
      mockState.unlistenCount += 1;
      mockState.resizeListeners = mockState.resizeListeners.filter(
        (fn) => fn !== cb,
      );
    };
  });

  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: 1280,
  });

  useTasksStore.setState({ tasks: [], ready: true });
  useApprovalsStore.setState({ pending: [], inboxOpen: false });
  useQuestionsStore.setState({ pending: [], ready: true, submitting: {} });
  useSettingsStore.setState((state) => ({
    settings: { ...state.settings, theme: "dark" },
  }));
  useUiStore.setState({
    view: "main",
    selectedTaskId: null,
    newTaskWorkspaceId: null,
    settingsCategory: "general",
    settingsOpenNonce: 0,
    sidebarCollapsed: false,
    sidebarMobileOpen: false,
    wideViewSidebarExpanded: false,
    approvalInboxAnchor: "rail",
    rightPanelOpen: false,
    paletteOpen: false,
    navHistory: [],
    navIndex: -1,
    canGoBack: false,
    canGoForward: false,
  });
  useUpdaterStore.getState().reset();
});

afterEach(() => {
  cleanup();
  resetUpdaterAdapter();
  vi.restoreAllMocks();
});

test("File Exit requests app exit and the close button requests window close", async () => {
  mockState.isTauri = true;
  const appExit = vi.spyOn(api, "appExit").mockResolvedValue(undefined);
  renderTitlebar();

  openMenu("文件");
  expect(
    await screen.findByRole("menuitem", { name: /新建聊天/ }),
  ).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /^设置/ })).toBeNull();
  fireEvent.click(await screen.findByRole("menuitem", { name: "退出" }));
  expect(appExit).toHaveBeenCalledTimes(1);
  expect(mockState.close).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "关闭窗口" }));
  expect(mockState.close).toHaveBeenCalledTimes(1);
  expect(appExit).toHaveBeenCalledTimes(1);
});

describe("Titlebar window maximize/restore icon", () => {
  test("tracks Tauri window isMaximized and onResized state changes and cleans up listener", async () => {
    mockState.isTauri = true;
    mockState.maximized = false;

    const { unmount } = renderTitlebar();

    const maxBtn = await screen.findByRole("button", { name: "最大化窗口" });
    expect(maxBtn.dataset.maximized).toBe("false");
    expect(maxBtn.querySelector('[data-window-icon="maximize"]')).toBeTruthy();

    fireEvent.click(maxBtn);

    await waitFor(() => {
      const restoreBtn = screen.getByRole("button", { name: "还原窗口" });
      expect(restoreBtn.dataset.maximized).toBe("true");
      expect(
        restoreBtn.querySelector('[data-window-icon="restore"]'),
      ).toBeTruthy();
    });
    expect(mockState.toggleMaximize).toHaveBeenCalledTimes(1);

    // Simulate OS Snap / double-click restoring window through onResized event.
    mockState.maximized = false;
    act(() => {
      for (const listener of mockState.resizeListeners) listener();
    });

    await waitFor(() => {
      const btn = screen.getByRole("button", { name: "最大化窗口" });
      expect(btn.dataset.maximized).toBe("false");
      expect(btn.querySelector('[data-window-icon="maximize"]')).toBeTruthy();
    });

    unmount();
    expect(mockState.unlistenCount).toBe(1);
  });
});

describe("Navigation history in useUiStore and Titlebar", () => {
  test("navigates back and forward, deduplicates consecutive views, caps at 50, and prunes deleted tasks", () => {
    const task1 = makeTask("t1");
    const task2 = makeTask("t2");
    useTasksStore.setState({ tasks: [task1, task2], ready: true });

    renderTitlebar();

    const backBtn = screen.getByRole("button", {
      name: "后退",
    }) as HTMLButtonElement;
    const forwardBtn = screen.getByRole("button", {
      name: "前进",
    }) as HTMLButtonElement;

    expect(backBtn.disabled).toBe(true);
    expect(forwardBtn.disabled).toBe(true);

    act(() => {
      useUiStore.getState().selectTask("t1");
      useUiStore.getState().selectTask("t1"); // duplicate ignored
      useUiStore.getState().selectTask("t2");
      useUiStore.getState().setView("board");
      useUiStore.getState().setView("board"); // duplicate ignored
      useUiStore.getState().setView("settings");
    });

    expect(useUiStore.getState().navHistory).toHaveLength(4);
    expect(backBtn.disabled).toBe(false);
    expect(forwardBtn.disabled).toBe(true);

    fireEvent.click(backBtn);
    expect(useUiStore.getState().view).toBe("board");
    expect(forwardBtn.disabled).toBe(false);

    fireEvent.click(backBtn);
    expect(useUiStore.getState().view).toBe("main");
    expect(useUiStore.getState().selectedTaskId).toBe("t2");

    fireEvent.click(forwardBtn);
    expect(useUiStore.getState().view).toBe("board");

    // Deleting t2 removes invalid t2 entries from history.
    act(() => {
      useTasksStore.setState({ tasks: [task1] });
    });

    expect(
      useUiStore
        .getState()
        .navHistory.some(
          (entry) => entry.view === "main" && entry.selectedTaskId === "t2",
        ),
    ).toBe(false);

    fireEvent.click(backBtn);
    expect(useUiStore.getState().view).toBe("main");
    expect(useUiStore.getState().selectedTaskId).toBe("t1");

    // Verify 50-step cap.
    act(() => {
      for (let i = 0; i < 65; i += 1) {
        useUiStore.getState().setView(i % 2 === 0 ? "board" : "settings");
      }
    });
    expect(useUiStore.getState().navHistory.length).toBeLessThanOrEqual(50);
  });
});

describe("Titlebar menus and responsive collapse", () => {
  test("binds real actions across File, Edit, View, and Help menus", async () => {
    const taskWithDiff = makeTask("t-diff", {
      diffStats: { files: 2, additions: 14, deletions: 3 },
    });
    useTasksStore.setState({ tasks: [taskWithDiff], ready: true });
    useUiStore.getState().selectTask("t-diff");

    const exportSpy = vi
      .spyOn(api, "diagnosticsExport")
      .mockResolvedValue("D:\\tmp\\diag.json");
    const openDirSpy = vi
      .spyOn(api, "diagnosticsOpenDir")
      .mockResolvedValue(undefined);

    setUpdaterAdapter({
      isDesktopRuntime: () => false,
      isDevBuild: () => true,
      getCurrentVersion: async () => "0.1.0",
      checkUpdate: async () => null,
      relaunchApp: async () => undefined,
      openExternalUrl: async () => undefined,
    });

    renderTitlebar();

    // File -> 新建聊天, and verify duplicate 检查更新 is removed from File menu.
    openMenu("文件");
    const newChatItem = await screen.findByRole("menuitem", {
      name: /新建聊天/,
    });
    expect(screen.queryByRole("menuitem", { name: /检查更新/ })).toBeNull();
    fireEvent.click(newChatItem);
    expect(useUiStore.getState().view).toBe("newTask");

    // File -> 导出诊断包
    openMenu("文件");
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /导出诊断包/ }),
    );
    await waitFor(() => expect(exportSpy).toHaveBeenCalledTimes(1));

    // Edit menu has no duplicate 全局搜索 (Ctrl+K lives once in View -> 命令面板).
    openMenu("编辑");
    expect(await screen.findByRole("menuitem", { name: /全选/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /全局搜索/ })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    // View -> 命令面板, 全屏审阅, and no redundant inline Theme radios.
    act(() => useUiStore.getState().selectTask("t-diff"));
    openMenu("视图");
    expect(screen.queryByRole("menuitemradio", { name: "浅色" })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: /命令面板/ }));
    expect(useUiStore.getState().paletteOpen).toBe(true);
    act(() => useUiStore.getState().setPaletteOpen(false));

    openMenu("视图");
    const reviewItem = await screen.findByRole("menuitem", {
      name: /全屏审阅/,
    });
    expect(reviewItem.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(reviewItem);
    expect(useUiStore.getState().view).toBe("review");

    // Help -> 快捷键一览 / 打开日志目录 / 检查更新 / 关于 Braid
    openMenu("帮助");
    expect(
      await screen.findByRole("menuitem", { name: /检查更新/ }),
    ).toBeTruthy();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "快捷键一览" }),
    );
    expect(useUiStore.getState().view).toBe("settings");
    expect(useUiStore.getState().settingsCategory).toBe("shortcuts");

    openMenu("帮助");
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "打开日志目录" }),
    );
    await waitFor(() => expect(openDirSpy).toHaveBeenCalledWith("logs"));

    openMenu("帮助");
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "关于 Braid" }),
    );
    expect(useUpdaterStore.getState().aboutOpen).toBe(true);
  });

  test("quick trigger click releasing over the first menu item keeps top menus open without triggering it", async () => {
    renderTitlebar();

    // Help: pointerDown on trigger -> immediate pointerUp on 快捷键一览 must NOT navigate to settings.
    fireEvent.pointerDown(screen.getByRole("button", { name: "帮助" }), {
      button: 0,
      ctrlKey: false,
    });
    const shortcutsItem = await screen.findByRole("menuitem", {
      name: "快捷键一览",
    });
    fireEvent.pointerUp(shortcutsItem, { button: 0 });
    expect(useUiStore.getState().view).toBe("main");
    expect(useUiStore.getState().settingsCategory).toBe("general");
    expect(screen.getByRole("menuitem", { name: "快捷键一览" })).toBeTruthy();

    // A deliberate click afterwards still opens the Shortcuts settings page.
    fireEvent.pointerDown(shortcutsItem, { button: 0 });
    fireEvent.pointerUp(shortcutsItem, { button: 0 });
    fireEvent.click(shortcutsItem);
    expect(useUiStore.getState().view).toBe("settings");
    expect(useUiStore.getState().settingsCategory).toBe("shortcuts");

    // File: pointerDown on trigger -> immediate pointerUp on 新建聊天 must NOT switch view.
    act(() => useUiStore.getState().setView("main"));
    fireEvent.pointerDown(screen.getByRole("button", { name: "文件" }), {
      button: 0,
      ctrlKey: false,
    });
    const newChatItem = await screen.findByRole("menuitem", {
      name: /新建聊天/,
    });
    fireEvent.pointerUp(newChatItem, { button: 0 });
    expect(useUiStore.getState().view).toBe("main");
    expect(screen.getByRole("menuitem", { name: /新建聊天/ })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // View: pointerDown on trigger -> immediate pointerUp on 隐藏任务侧栏 must NOT collapse sidebar.
    fireEvent.pointerDown(screen.getByRole("button", { name: "视图" }), {
      button: 0,
      ctrlKey: false,
    });
    const toggleSidebarItem = await screen.findByRole("menuitem", {
      name: /隐藏任务侧栏/,
    });
    fireEvent.pointerUp(toggleSidebarItem, { button: 0 });
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);
    expect(screen.getByRole("menuitem", { name: /隐藏任务侧栏/ })).toBeTruthy();
  });

  test("counts blocking questionnaires in titlebar pill and anchors ApprovalInbox below the pill", async () => {
    useApprovalsStore.setState({
      pending: [
        {
          taskId: "t1",
          taskTitle: "审批任务",
          provider: "agy",
          requestId: "r1",
          title: "运行命令：pnpm test",
          detail: null,
          options: [
            { id: "allow", label: "Allow", kind: "allowOnce" },
            { id: "deny", label: "Deny", kind: "rejectOnce" },
          ],
          requestedAt: 1000,
        },
      ],
      inboxOpen: false,
    });
    useQuestionsStore.setState({
      pending: [
        {
          taskId: "t2",
          taskTitle: "问卷任务",
          provider: "codex",
          requestId: "q1",
          itemId: "item-1",
          title: "确认目标分支",
          mode: "blockingRpc",
          questions: [
            {
              id: "branch",
              header: "分支",
              prompt: "合入哪个分支？",
              options: [
                {
                  id: "main",
                  label: "main",
                  description: null,
                  recommended: true,
                },
              ],
              allowOther: false,
              multiSelect: false,
              isSecret: false,
            },
          ],
          requestedAt: 2000,
        },
      ],
      ready: true,
      submitting: {},
    });

    renderTitlebar();
    const pill = screen.getByRole("button", { name: /2 条待审批或问卷/ });
    expect(pill.textContent).toContain("2 待处理");

    fireEvent.click(pill);
    const inbox = await screen.findByRole("region", { name: "审批收件箱" });
    expect(
      inbox.closest("[data-inbox-anchor]")?.getAttribute("data-inbox-anchor"),
    ).toBe("titlebar");
    expect(within(inbox).getByText("确认目标分支 · 1 个问题")).toBeTruthy();
    expect(within(inbox).getByRole("button", { name: /允许/ })).toBeTruthy();
    expect(within(inbox).getByRole("button", { name: /拒绝/ })).toBeTruthy();
  });

  test("disables Fullscreen Review when current task has no changes", async () => {
    const cleanTask = makeTask("t-clean");
    useTasksStore.setState({ tasks: [cleanTask], ready: true });
    useUiStore.getState().selectTask("t-clean");

    renderTitlebar();
    openMenu("视图");
    const reviewItem = await screen.findByRole("menuitem", {
      name: /全屏审阅/,
    });
    expect(reviewItem.getAttribute("aria-disabled")).toBe("true");
  });

  test("collapses four menus into compact menu button below 640px and displays update capsule", () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 560,
    });
    useUpdaterStore.setState({
      status: "available",
      updateInfo: {
        currentVersion: "0.1.0-alpha.1",
        version: "0.1.0-alpha.2",
      },
    });

    renderTitlebar();

    expect(screen.queryByRole("button", { name: "文件" })).toBeNull();
    expect(screen.getByRole("button", { name: "打开应用菜单" })).toBeTruthy();

    const updatePill = screen.getByRole("button", {
      name: /新版本 v0\.1\.0-alpha\.2/,
    });
    fireEvent.click(updatePill);
    expect(useUpdaterStore.getState().dialogOpen).toBe(true);

    // Ensure window controls remain present and accessible.
    const controls = screen.getByRole("group", { name: "窗口控制" });
    expect(
      within(controls).getByRole("button", { name: "关闭窗口" }),
    ).toBeTruthy();
  });

  test("restores focus to editable input for Edit menu select-all, copy, and paste", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue(" + pasted");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText },
    });

    render(
      <TooltipProvider delayDuration={0}>
        <Titlebar />
        <textarea aria-label="编辑测试输入框" defaultValue="hello braid" />
      </TooltipProvider>,
    );

    const textarea = screen.getByLabelText(
      "编辑测试输入框",
    ) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(0, 5);

    openMenu("编辑");
    fireEvent.click(await screen.findByRole("menuitem", { name: /复制/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("hello"));

    textarea.focus();
    textarea.setSelectionRange(11, 11);
    openMenu("编辑");
    fireEvent.click(await screen.findByRole("menuitem", { name: /粘贴/ }));
    await waitFor(() => expect(textarea.value).toBe("hello braid + pasted"));

    textarea.focus();
    openMenu("编辑");
    fireEvent.click(await screen.findByRole("menuitem", { name: /全选/ }));
    await waitFor(() => {
      expect(textarea.selectionStart).toBe(0);
      expect(textarea.selectionEnd).toBe(textarea.value.length);
    });
  });

  test("dynamically enables/disables Edit menu items based on selection and editable context", async () => {
    const unbind = bindSelectionScope();
    render(
      <TooltipProvider delayDuration={0}>
        <Titlebar />
        <div data-selection-zone="conversation">
          <p data-testid="conv-paragraph">只读对话文本</p>
        </div>
        <textarea aria-label="可编辑区" defaultValue="editable text" />
      </TooltipProvider>,
    );

    const isDisabled = async (pattern: RegExp) =>
      (await screen.findByRole("menuitem", { name: pattern })).getAttribute(
        "aria-disabled",
      ) === "true";

    // 1. No active input, no selection, no zone interaction -> all 6 Edit items disabled.
    openMenu("编辑");
    expect(await isDisabled(/撤销/)).toBe(true);
    expect(await isDisabled(/重做/)).toBe(true);
    expect(await isDisabled(/剪切/)).toBe(true);
    expect(await isDisabled(/复制/)).toBe(true);
    expect(await isDisabled(/粘贴/)).toBe(true);
    expect(await isDisabled(/全选/)).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });

    // 2. Read-only conversation text selected -> only Copy & Select All enabled.
    const paragraph = screen.getByTestId("conv-paragraph");
    fireEvent.pointerDown(paragraph, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(window);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    openMenu("编辑");
    expect(await isDisabled(/撤销/)).toBe(true);
    expect(await isDisabled(/重做/)).toBe(true);
    expect(await isDisabled(/剪切/)).toBe(true);
    expect(await isDisabled(/复制/)).toBe(false);
    expect(await isDisabled(/粘贴/)).toBe(true);
    expect(await isDisabled(/全选/)).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });

    // 3. Writable textarea focused with collapsed caret -> Undo/Redo/Paste/SelectAll enabled; Cut/Copy disabled.
    selection?.removeAllRanges();
    const textarea = screen.getByLabelText("可编辑区") as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(3, 3);

    openMenu("编辑");
    expect(await isDisabled(/撤销/)).toBe(false);
    expect(await isDisabled(/重做/)).toBe(false);
    expect(await isDisabled(/剪切/)).toBe(true);
    expect(await isDisabled(/复制/)).toBe(true);
    expect(await isDisabled(/粘贴/)).toBe(false);
    expect(await isDisabled(/全选/)).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });

    // 4. Writable textarea with selected range -> Cut & Copy also enabled.
    textarea.focus();
    textarea.setSelectionRange(0, 8);
    openMenu("编辑");
    expect(await isDisabled(/剪切/)).toBe(false);
    expect(await isDisabled(/复制/)).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });

    selection?.removeAllRanges();
    unbind();
  });
});
