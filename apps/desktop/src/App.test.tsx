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
import { useSettingsStore } from "./stores/settings";
import { useUiStore } from "./stores/ui";
import { useWorkspacesStore } from "./stores/workspaces";

afterEach(() => {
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
  expect(screen.queryByRole("tab", { name: "Terminal" })).toBeNull();

  act(() =>
    useUiStore
      .getState()
      .openRightPanel("files", { path: "src/auth/login.ts", turnId: "turn-1" }),
  );
  expect(useUiStore.getState().rightPanelPayload).toEqual({
    path: "src/auth/login.ts",
    turnId: "turn-1",
  });
  expect(screen.getByRole("tabpanel").textContent).toContain("FilesPanel");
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
  expect(within(main).getByRole("heading", { name: "看板" })).toBeTruthy();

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
  expect(main.querySelector('[data-category="shortcuts"]')).toBeTruthy();

  fireEvent.pointerDown(helpTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(helpTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "关于 Braid" }));
  const aboutDialog = await screen.findByRole("dialog", { name: "Braid" });
  expect(aboutDialog.textContent).toContain("本地多 Coding Agent 并行工作台");
}, 20_000);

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
