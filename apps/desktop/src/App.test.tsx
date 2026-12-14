import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { addWorkspace } from "./app/actions";
import { resetPreviewMemory } from "./features/preview";
import { useUpdaterStore } from "./features/updater";
import { api } from "./lib/ipc";
import { useApprovalsStore } from "./stores/approvals";
import { useQuestionsStore } from "./stores/questions";
import { useSettingsStore } from "./stores/settings";
import { useUiStore } from "./stores/ui";
import { useWorkspacesStore } from "./stores/workspaces";

afterEach(() => {
  useUpdaterStore.getState().closeAbout();
  useApprovalsStore.getState().reset();
  useQuestionsStore.getState().reset();
  useUiStore.setState({
    view: "main",
    paletteOpen: false,
    sidebarCollapsed: false,
    sidebarMobileOpen: false,
    wideViewSidebarExpanded: false,
    approvalInboxAnchor: "rail",
    settingsCategory: "general",
  });
  useUiStore.getState().resetNavigationHistory();
  cleanup();
  resetPreviewMemory(true);
  localStorage.clear();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

test("starts the mock shell and routes tasks, palette commands and right tabs", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  const main = screen.getByRole("main");
  expect(main.dataset.ipc).toBe("mock");
  const sidebar = screen.getByRole("complementary", { name: "任务侧栏" });
  // 数据来自 WP-02 mockApi 预置：置顶任务排在侧栏第一位。
  const pinned = await within(sidebar).findByRole("button", {
    name: "登录流程补充 OTP 校验",
  });
  const migration = within(sidebar).getByRole("button", {
    name: "运行数据库迁移预检脚本",
  });
  // WP-36: 右面板默认收起，避免空闲态占屏。
  expect(screen.queryByRole("tab", { name: "变更" })).toBeNull();
  expect(useUiStore.getState().rightPanelOpen).toBe(false);

  act(() => useUiStore.getState().toggleRightPanel());
  expect(
    screen.getByRole("tab", { name: "变更" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByRole("tab", { name: "预览" })).not.toBeNull();
  expect(screen.getByRole("tab", { name: "终端" })).not.toBeNull();

  act(() =>
    useUiStore
      .getState()
      .openRightPanel("preview", { url: "http://localhost:5173" }),
  );
  await waitFor(
    () =>
      expect(
        screen
          .getByTitle("网页预览：http://localhost:5173/")
          .getAttribute("src"),
      ).toBe("http://localhost:5173/"),
    { timeout: 5000 },
  );

  act(() =>
    useUiStore
      .getState()
      .openRightPanel("files", { path: "src/auth/login.ts", turnId: "turn-1" }),
  );
  expect(useUiStore.getState().rightPanelPayload).toEqual({
    path: "src/auth/login.ts",
    turnId: "turn-1",
  });
  await waitFor(() =>
    expect(screen.getByRole("tabpanel").textContent).toContain("FilesPanel"),
  );
  fireEvent.keyDown(window, { key: "1", ctrlKey: true });
  await waitFor(() => expect(pinned.getAttribute("aria-current")).toBe("true"));

  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "命令面板" });
  const search = within(dialog).getByRole("combobox");
  fireEvent.change(search, { target: { value: "#数据库" } });
  fireEvent.click(
    within(dialog).getByRole("option", { name: /运行数据库迁移预检脚本/ }),
  );
  await waitFor(() =>
    expect(migration.getAttribute("aria-current")).toBe("true"),
  );

  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const commands = await screen.findByRole("dialog", { name: "命令面板" });
  fireEvent.change(within(commands).getByRole("combobox"), {
    target: { value: ">打开看板" },
  });
  fireEvent.click(within(commands).getByRole("option", { name: /打开看板/ }));
  await waitFor(() => expect(main.dataset.view).toBe("board"));
  expect(
    await within(main).findByRole("heading", { name: "看板" }),
  ).toBeTruthy();

  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const content = await screen.findByRole("dialog", { name: "命令面板" });
  fireEvent.change(within(content).getByRole("combobox"), {
    target: { value: "#tests/login.spec.ts" },
  });
  fireEvent.click(
    await within(content).findByRole("option", {
      name: /tests\/login\.spec\.ts/,
    }),
  );
  await waitFor(() => {
    const restoredSidebar = screen.getByRole("complementary", {
      name: "任务侧栏",
    });
    expect(
      within(restoredSidebar)
        .getByRole("button", { name: "登录流程补充 OTP 校验" })
        .getAttribute("aria-current"),
    ).toBe("true");
  });
  fireEvent.keyDown(window, { key: "B", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(main.dataset.view).toBe("board"));

  await act(async () => {
    await useSettingsStore.getState().setTheme("light");
    await useSettingsStore.getState().setDensity("comfortable");
  });
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(document.documentElement.dataset.density).toBe("comfortable");
  await act(async () => {
    await useSettingsStore.getState().load();
  });
  expect(useSettingsStore.getState().settings).toMatchObject({
    theme: "light",
    density: "comfortable",
  });

  // WP-47: Titlebar Back/Forward navigation, Help -> Shortcuts & About dialog.
  const backButton = screen.getByRole("button", { name: "后退" });
  fireEvent.click(backButton);
  await waitFor(() => expect(main.dataset.view).toBe("main"));
  const forwardButton = screen.getByRole("button", { name: "前进" });
  fireEvent.click(forwardButton);
  await waitFor(() => expect(main.dataset.view).toBe("board"));

  const helpTrigger = screen.getByRole("button", { name: "帮助" });
  fireEvent.pointerDown(helpTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(helpTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "快捷键一览" }));
  await waitFor(() => expect(main.dataset.view).toBe("settings"));
  await waitFor(() =>
    expect(main.querySelector('[data-category="shortcuts"]')).toBeTruthy(),
  );
  expect(screen.queryByRole("complementary", { name: "任务侧栏" })).toBeNull();
  expect(screen.getByRole("complementary", { name: "设置导航" })).toBeTruthy();

  fireEvent.pointerDown(helpTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(helpTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "关于 Braid" }));
  const aboutDialog = await screen.findByRole("dialog", { name: "Braid" });
  expect(aboutDialog.textContent).toContain("本地多 Coding Agent 并行工作台");
}, 20_000);

test("rail toggles the effective theme above quota and persists the explicit choice", async () => {
  let osDark = true;
  const appearanceChanges = new EventTarget();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === "(prefers-color-scheme: dark)" && osDark;
    },
    addEventListener:
      appearanceChanges.addEventListener.bind(appearanceChanges),
    removeEventListener:
      appearanceChanges.removeEventListener.bind(appearanceChanges),
  }));
  const originalTheme = useSettingsStore.getState().settings.theme;
  await useSettingsStore.getState().setTheme("system");
  render(<App />);

  const rail = within(screen.getByRole("navigation", { name: "主导航" }));
  const dark = () => rail.getByRole("button", { name: "切换至深色主题" });
  const light = () => rail.getByRole("button", { name: "切换至浅色主题" });
  try {
    expect(light().querySelector(".lucide-sun")).toBeTruthy();
    expect(
      light().nextElementSibling?.contains(
        rail.getByRole("button", { name: "账号额度" }),
      ),
    ).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
    act(() => {
      osDark = false;
      appearanceChanges.dispatchEvent(new Event("change"));
    });
    expect(dark().querySelector(".lucide-moon")).toBeTruthy();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(useSettingsStore.getState().settings.theme).toBe("system");

    fireEvent.click(dark());
    await waitFor(() =>
      expect(document.documentElement.dataset.theme).toBe("dark"),
    );
    expect((await api.settingsGet()).theme).toBe("dark");
    fireEvent.click(light());
    await waitFor(() =>
      expect(document.documentElement.dataset.theme).toBe("light"),
    );
    expect((await api.settingsGet()).theme).toBe("light");
  } finally {
    await act(() => useSettingsStore.getState().setTheme(originalTheme));
  }
});

test("replaces project sidebar with SettingsNav in settings view and restores it on return", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  const main = screen.getByRole("main");
  expect(screen.getByRole("complementary", { name: "任务侧栏" })).toBeTruthy();

  // Open shortcuts via Help menu -> switches left sidebar slot to SettingsNav with no nested nav inside main.
  const helpTrigger = screen.getByRole("button", { name: "帮助" });
  fireEvent.pointerDown(helpTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(helpTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "快捷键一览" }));
  await waitFor(() => expect(main.dataset.view).toBe("settings"));
  expect(screen.queryByRole("complementary", { name: "任务侧栏" })).toBeNull();
  const settingsNav = screen.getByRole("complementary", { name: "设置导航" });
  expect(main.querySelector(".settings-nav")).toBeNull();
  await waitFor(() =>
    expect(main.querySelector('[data-category="shortcuts"]')).toBeTruthy(),
  );
  expect(
    within(settingsNav)
      .getByRole("button", { name: "快捷键" })
      .getAttribute("aria-current"),
  ).toBe("page");

  // Search inside SettingsNav and jump to Providers.
  const navSearch = within(settingsNav).getByLabelText("搜索设置");
  fireEvent.change(navSearch, { target: { value: "SSH" } });
  fireEvent.keyDown(navSearch, { key: "Enter" });
  await waitFor(() =>
    expect(main.querySelector('[data-category="providers"]')).toBeTruthy(),
  );

  // Returning from SettingsNav restores the project sidebar.
  fireEvent.click(within(settingsNav).getByRole("button", { name: "返回" }));
  await waitFor(() =>
    expect(
      screen.getByRole("complementary", { name: "任务侧栏" }),
    ).toBeTruthy(),
  );
  expect(screen.queryByRole("complementary", { name: "设置导航" })).toBeNull();

  // Rail Settings <-> Rail Chat toggles between SettingsNav and project sidebar.
  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  await waitFor(() => expect(main.dataset.view).toBe("settings"));
  expect(screen.getByRole("complementary", { name: "设置导航" })).toBeTruthy();
  expect(screen.queryByRole("complementary", { name: "任务侧栏" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "聊天" }));
  await waitFor(() => expect(main.dataset.view).not.toBe("settings"));
  expect(screen.getByRole("complementary", { name: "任务侧栏" })).toBeTruthy();
  expect(screen.queryByRole("complementary", { name: "设置导航" })).toBeNull();
}, 15_000);

test("renders compact settings switcher and SettingsNav mobile drawer on narrow viewports (< 860px)", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 720,
  });
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("860px"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  try {
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    const main = screen.getByRole("main");
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await waitFor(() => expect(main.dataset.view).toBe("settings"));
    expect(
      screen.queryByRole("complementary", { name: "设置导航" }),
    ).toBeNull();

    const compactTabs = within(main).getByRole("navigation", {
      name: "设置分类快捷切换",
    });
    fireEvent.click(within(compactTabs).getByRole("button", { name: "外观" }));
    expect(main.querySelector('[data-category="appearance"]')).toBeTruthy();

    // Opening mobile settings drawer reveals full SettingsNav and auto-closes after selection.
    fireEvent.click(within(main).getByRole("button", { name: "展开设置导航" }));
    const drawer = screen.getByRole("complementary", { name: "设置导航" });
    fireEvent.click(within(drawer).getByRole("button", { name: "高级" }));
    await waitFor(() =>
      expect(main.querySelector('[data-category="advanced"]')).toBeTruthy(),
    );
    expect(
      screen.queryByRole("complementary", { name: "设置导航" }),
    ).toBeNull();
  } finally {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: originalWidth,
    });
  }
}, 15_000);

test("adds a browser workspace from a Windows path with spaces and Chinese characters", async () => {
  const path = "D:\\Braid 验收\\新工作区";
  const prompt = vi
    .spyOn(window, "prompt")
    .mockReturnValueOnce(path)
    .mockReturnValueOnce(null);
  try {
    await addWorkspace();
    const { activeWorkspaceId, workspaces } = useWorkspacesStore.getState();
    expect(
      workspaces.find((workspace) => workspace.id === activeWorkspaceId),
    ).toMatchObject({ name: "新工作区", path });
    expect(useUiStore.getState().view).toBe("newTask");
    await addWorkspace();
    expect(useWorkspacesStore.getState().workspaces).toEqual(workspaces);
  } finally {
    prompt.mockRestore();
  }
});

test("WP-96: connects questions store in AppShell, uses dual inbox anchors, removes redundant sidebar bell & schedule button, and auto-collapses sidebar on wide views", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: 1200,
  });

  try {
    render(<App />);

    const sidebar = screen.getByRole("complementary", { name: "任务侧栏" });
    // Redundant sidebar bell and colliding "新建任务" button are gone.
    expect(
      within(sidebar).queryByRole("button", { name: /通知与审批/ }),
    ).toBeNull();
    expect(
      within(sidebar).queryByRole("button", { name: "新建任务" }),
    ).toBeNull();
    expect(
      within(sidebar).getByRole("button", { name: "新聊天" }),
    ).toBeTruthy();

    // B1: useQuestionsStore.connect() is mounted by AppShell so blockingRpc questions
    // appear in ApprovalInbox and are counted in both rail and titlebar badges.
    const rail = within(screen.getByRole("navigation", { name: "主导航" }));
    await waitFor(() => {
      const railInboxBtn = rail.getByRole("button", { name: /审批收件箱/ });
      expect(Number(railInboxBtn.dataset.count)).toBeGreaterThanOrEqual(1);
    });

    const initialCount = Number(
      rail.getByRole("button", { name: /审批收件箱/ }).dataset.count,
    );

    act(() => {
      useQuestionsStore.getState().applyEvent({
        taskId: "task-idle-unread",
        seq: 88,
        ts: Date.now(),
        turnId: "turn-q-1",
        event: {
          type: "questionRequested",
          requestId: "q-wp96-blocking",
          itemId: "item-q-1",
          title: "请选择发布环境",
          mode: "blockingRpc",
          questions: [
            {
              id: "env",
              header: "环境",
              prompt: "目标发布环境是？",
              options: [
                {
                  id: "staging",
                  label: "预发",
                  description: null,
                  recommended: true,
                },
                {
                  id: "prod",
                  label: "生产",
                  description: null,
                  recommended: false,
                },
              ],
              allowOther: false,
              multiSelect: false,
              isSecret: false,
            },
          ],
        },
      });
    });

    const expectedCount = initialCount + 1;
    const titlebarPill = await screen.findByRole("button", {
      name: new RegExp(`${expectedCount} 条待审批或问卷`),
    });
    expect(titlebarPill.dataset.count).toBe(String(expectedCount));
    expect(
      rail.getByRole("button", {
        name: new RegExp(`${expectedCount} 条待处理`),
      }).dataset.count,
    ).toBe(String(expectedCount));

    // Clicking the titlebar pill opens the inbox anchored to the titlebar (top-right).
    fireEvent.click(titlebarPill);
    const titlebarInbox = await screen.findByRole("region", {
      name: "审批收件箱",
    });
    expect(
      titlebarInbox
        .closest("[data-inbox-anchor]")
        ?.getAttribute("data-inbox-anchor"),
    ).toBe("titlebar");
    expect(within(titlebarInbox).getByText(/请选择发布环境/)).toBeTruthy();

    // Close and open from the left rail -> anchored to the rail (left).
    fireEvent.keyDown(titlebarInbox, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "审批收件箱" })).toBeNull(),
    );

    fireEvent.click(rail.getByRole("button", { name: /审批收件箱/ }));
    const railInbox = await screen.findByRole("region", { name: "审批收件箱" });
    expect(
      railInbox
        .closest("[data-inbox-anchor]")
        ?.getAttribute("data-inbox-anchor"),
    ).toBe("rail");
    fireEvent.keyDown(railInbox, { key: "Escape" });

    // Wide-view auto-collapse at 1200px: Board & Usage collapse sidebar without changing user pref.
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);
    fireEvent.click(rail.getByRole("button", { name: "看板" }));
    await waitFor(() => {
      expect(screen.getByRole("main").dataset.view).toBe("board");
      expect(
        screen.queryByRole("complementary", { name: "任务侧栏" }),
      ).toBeNull();
    });
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);

    // Manual toggle expands sidebar on Board without persisting collapse state.
    fireEvent.click(screen.getByRole("button", { name: "显示任务侧栏" }));
    expect(
      screen.getByRole("complementary", { name: "任务侧栏" }),
    ).toBeTruthy();
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);

    // Switching to Usage auto-collapses again.
    fireEvent.click(rail.getByRole("button", { name: "用量统计" }));
    await waitFor(() => {
      expect(screen.getByRole("main").dataset.view).toBe("usage");
      expect(
        screen.queryByRole("complementary", { name: "任务侧栏" }),
      ).toBeNull();
    });

    // Returning to Chat restores the user's open sidebar automatically.
    fireEvent.click(rail.getByRole("button", { name: "聊天" }));
    await waitFor(() => {
      expect(
        screen.getByRole("complementary", { name: "任务侧栏" }),
      ).toBeTruthy();
    });
  } finally {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: originalWidth,
    });
  }
}, 20_000);
