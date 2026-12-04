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
  history.replaceState(null, "", "/?demo=1");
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
  const login = await within(sidebar).findByRole("button", {
    name: "重构登录流程支持 OTP",
  });
  expect(login.getAttribute("aria-current")).toBe("true");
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
  expect(
    within(sidebar)
      .getByRole("button", { name: "修复 CI 构建失败" })
      .getAttribute("aria-current"),
  ).toBe("true");

  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "命令面板" });
  const search = within(dialog).getByRole("combobox");
  fireEvent.change(search, { target: { value: "#登录" } });
  fireEvent.click(within(dialog).getByRole("option", { name: /重构登录流程/ }));
  await waitFor(() => expect(login.getAttribute("aria-current")).toBe("true"));

  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const commands = await screen.findByRole("dialog", { name: "命令面板" });
  fireEvent.change(within(commands).getByRole("combobox"), {
    target: { value: ">打开看板" },
  });
  fireEvent.click(within(commands).getByRole("option", { name: /打开看板/ }));
  await waitFor(() => expect(main.dataset.view).toBe("board"));
  expect(within(main).getByText("BoardView")).toBeTruthy();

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
