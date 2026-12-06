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
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
});
