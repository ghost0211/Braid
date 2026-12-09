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
import { useUpdaterStore } from "./features/updater";
import { api } from "./lib/ipc";
import { useSettingsStore } from "./stores/settings";
import { useUiStore } from "./stores/ui";
import { useWorkspacesStore } from "./stores/workspaces";

afterEach(() => {
  useUpdaterStore.getState().closeAbout();
  useUiStore.setState({
    view: "main",
    paletteOpen: false,
    sidebarCollapsed: false,
    sidebarMobileOpen: false,
    settingsCategory: "general",
  });
  useUiStore.getState().resetNavigationHistory();
  cleanup();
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
  expect(screen.queryByRole("tab", { name: "Changes" })).toBeNull();
  expect(useUiStore.getState().rightPanelOpen).toBe(false);

  act(() => useUiStore.getState().toggleRightPanel());
  expect(
    screen.getByRole("tab", { name: "Changes" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByRole("tab", { name: "Terminal" })).not.toBeNull();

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
  await waitFor(() => expect(pinned.getAttribute("aria-current")).toBe("true"));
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
