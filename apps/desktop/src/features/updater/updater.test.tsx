import type { Task } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  AboutDialog,
  countActiveTasks,
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  resetUpdaterAdapter,
  STARTUP_CHECK_DELAY_MS,
  scheduleStartupUpdateCheck,
  setUpdaterAdapter,
  UpdateDialog,
  type UpdaterAdapter,
  type UpdaterDownloadEvent,
  UpdaterHost,
  useUpdaterStore,
} from "./index";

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

function createMockAdapter(
  overrides: Partial<UpdaterAdapter> = {},
): UpdaterAdapter {
  return {
    isDesktopRuntime: () => true,
    isDevBuild: () => false,
    getCurrentVersion: async () => "0.1.0-alpha.1",
    checkUpdate: async () => null,
    relaunchApp: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    openExternalUrl: vi
      .fn<(url: string) => Promise<void>>()
      .mockResolvedValue(undefined),
    ...overrides,
  };
}

function renderDialogs() {
  return render(
    <TooltipProvider delayDuration={0}>
      <UpdateDialog />
      <AboutDialog />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  useTasksStore.setState({ tasks: [], ready: true });
  useSettingsStore.setState((state) => ({
    settings: { ...state.settings, autoCheckUpdates: true },
  }));
  useUpdaterStore.getState().reset();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetUpdaterAdapter();
  useSettingsStore.setState((state) => ({
    settings: { ...state.settings, autoCheckUpdates: true },
  }));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Updater store & UpdateDialog", () => {
  test("handles browser preview mode gracefully without crashing", async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    setUpdaterAdapter(
      createMockAdapter({
        isDesktopRuntime: () => false,
        getCurrentVersion: async () => "0.1.0",
        openExternalUrl,
      }),
    );

    renderDialogs();

    await act(async () => {
      await useUpdaterStore
        .getState()
        .checkForUpdates({ silent: true, openDialog: false });
    });
    expect(useUpdaterStore.getState().status).toBe("idle");

    await act(async () => {
      await useUpdaterStore.getState().checkForUpdates({ openDialog: true });
    });

    expect(useUpdaterStore.getState().status).toBe("unsupported");
    expect(screen.getByText("当前为浏览器预览模式")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "打开 Releases 页面" }));
    expect(openExternalUrl).toHaveBeenCalledWith(GITHUB_RELEASES_URL);
  });

  test("schedules silent startup check after 5s only on production desktop builds and swallows errors", async () => {
    vi.useFakeTimers();
    const checkUpdate = vi.fn().mockRejectedValue(new Error("offline"));

    // Dev build should not schedule silent check.
    setUpdaterAdapter(
      createMockAdapter({
        isDesktopRuntime: () => true,
        isDevBuild: () => true,
        checkUpdate,
      }),
    );
    const cancelDev = scheduleStartupUpdateCheck();
    await vi.advanceTimersByTimeAsync(STARTUP_CHECK_DELAY_MS + 100);
    expect(checkUpdate).not.toHaveBeenCalled();
    cancelDev();

    // Production desktop build fires after 5s and stays quiet on network failure.
    setUpdaterAdapter(
      createMockAdapter({
        isDesktopRuntime: () => true,
        isDevBuild: () => false,
        checkUpdate,
      }),
    );
    const cancelProd = scheduleStartupUpdateCheck();
    await vi.advanceTimersByTimeAsync(STARTUP_CHECK_DELAY_MS - 100);
    expect(checkUpdate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(checkUpdate).toHaveBeenCalledTimes(1);
    expect(useUpdaterStore.getState().status).toBe("idle");
    expect(useUpdaterStore.getState().dialogOpen).toBe(false);
    cancelProd();
  });

  test("UpdaterHost skips startup silent check when autoCheckUpdates is false while manual checks remain available", async () => {
    vi.useFakeTimers();
    const checkUpdate = vi.fn().mockResolvedValue(null);
    setUpdaterAdapter(
      createMockAdapter({
        isDesktopRuntime: () => true,
        isDevBuild: () => false,
        checkUpdate,
      }),
    );
    useSettingsStore.setState((state) => ({
      settings: { ...state.settings, autoCheckUpdates: false },
    }));

    const { unmount } = render(
      <TooltipProvider delayDuration={0}>
        <UpdaterHost />
      </TooltipProvider>,
    );

    await vi.advanceTimersByTimeAsync(STARTUP_CHECK_DELAY_MS + 500);
    expect(checkUpdate).not.toHaveBeenCalled();

    // Manual update check still runs normally regardless of autoCheckUpdates.
    await act(async () => {
      await useUpdaterStore.getState().checkForUpdates({ openDialog: true });
    });
    expect(checkUpdate).toHaveBeenCalledTimes(1);
    expect(useUpdaterStore.getState().status).toBe("upToDate");
    unmount();
  });

  test("shows up-to-date and error states with retry and Releases fallback", async () => {
    const checkUpdate = vi
      .fn()
      .mockRejectedValueOnce(new Error("网络请求超时"))
      .mockResolvedValueOnce(null);
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);

    setUpdaterAdapter(
      createMockAdapter({
        checkUpdate,
        openExternalUrl,
      }),
    );

    renderDialogs();

    await act(async () => {
      await useUpdaterStore.getState().checkForUpdates({ openDialog: true });
    });
    expect(screen.getByText("检查或安装更新失败")).toBeTruthy();
    expect(screen.getByText("网络请求超时")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "打开 Releases 页面" }));
    expect(openExternalUrl).toHaveBeenCalledWith(GITHUB_RELEASES_URL);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() =>
      expect(screen.getByText("当前已是最新版本")).toBeTruthy(),
    );
  });

  test("protects running and awaitingApproval tasks before downloading, reports progress, and relaunches", async () => {
    let emitProgress: ((event: UpdaterDownloadEvent) => void) | undefined;
    let finishDownload!: () => void;
    const downloadAndInstall = vi.fn(
      (onEvent?: (event: UpdaterDownloadEvent) => void) => {
        emitProgress = onEvent;
        return new Promise<void>((resolve) => {
          finishDownload = resolve;
        });
      },
    );
    const relaunchApp = vi.fn().mockResolvedValue(undefined);

    setUpdaterAdapter(
      createMockAdapter({
        relaunchApp,
        checkUpdate: async () => ({
          currentVersion: "0.1.0-alpha.1",
          version: "0.1.0-alpha.2",
          date: "2026-12-07T02:00:00Z",
          body: "- 重构顶部标题栏与圆角内框\n- 支持应用内热更新",
          downloadAndInstall,
        }),
      }),
    );

    const tasks = [
      makeTask("t1", { status: "running" }),
      makeTask("t2", { status: "awaitingApproval" }),
      makeTask("t3", { status: "idle" }),
      makeTask("t4", { status: "running", archived: true }),
    ];
    expect(countActiveTasks(tasks)).toBe(2);
    useTasksStore.setState({ tasks, ready: true });

    renderDialogs();

    await act(async () => {
      await useUpdaterStore.getState().checkForUpdates({ openDialog: true });
    });

    expect(screen.getByText("v0.1.0-alpha.1")).toBeTruthy();
    expect(screen.getByText("v0.1.0-alpha.2")).toBeTruthy();
    expect(
      screen.getByText("当前有 2 个任务正在运行，重启安装将中断这些任务"),
    ).toBeTruthy();

    // First click must require confirmation rather than immediately downloading.
    fireEvent.click(screen.getByRole("button", { name: "下载并重启更新" }));
    expect(downloadAndInstall).not.toHaveBeenCalled();

    const confirmBtn = screen.getByRole("button", { name: "仍要下载并重启" });
    fireEvent.click(screen.getByRole("button", { name: "暂不更新" }));
    expect(screen.queryByRole("button", { name: "仍要下载并重启" })).toBeNull();

    // Trigger confirmation again and confirm.
    fireEvent.click(screen.getByRole("button", { name: "下载并重启更新" }));
    fireEvent.click(screen.getByRole("button", { name: "仍要下载并重启" }));
    expect(confirmBtn).toBeTruthy();
    expect(downloadAndInstall).toHaveBeenCalledTimes(1);

    act(() => {
      emitProgress?.({ event: "Started", data: { contentLength: 1000 } });
      emitProgress?.({ event: "Progress", data: { chunkLength: 450 } });
    });

    const bar = screen.getByRole("progressbar", { name: "更新下载进度" });
    expect(bar.getAttribute("aria-valuenow")).toBe("45");

    act(() => {
      emitProgress?.({ event: "Progress", data: { chunkLength: 550 } });
      emitProgress?.({ event: "Finished" });
      finishDownload();
    });

    await waitFor(() => expect(relaunchApp).toHaveBeenCalledTimes(1));
  });

  test("downloads immediately without interruption guard when no active tasks exist", async () => {
    const downloadAndInstall = vi.fn().mockResolvedValue(undefined);
    const relaunchApp = vi.fn().mockResolvedValue(undefined);
    setUpdaterAdapter(
      createMockAdapter({
        relaunchApp,
        checkUpdate: async () => ({
          currentVersion: "0.1.0-alpha.1",
          version: "0.1.0-alpha.2",
          downloadAndInstall,
        }),
      }),
    );

    renderDialogs();
    await act(async () => {
      await useUpdaterStore.getState().checkForUpdates({ openDialog: true });
    });

    fireEvent.click(screen.getByRole("button", { name: "下载并重启更新" }));
    await waitFor(() => expect(downloadAndInstall).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(relaunchApp).toHaveBeenCalledTimes(1));
  });

  test("renders structured Markdown release notes with clickable links and a release page shortcut", async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    setUpdaterAdapter(
      createMockAdapter({
        openExternalUrl,
        checkUpdate: async () => ({
          currentVersion: "0.8.1",
          version: "0.8.2",
          date: "2026-12-24T04:00:00Z",
          body: [
            "### 桌面交互精修",
            "- **跨面板选区隔离**：支持 `data-selection-zone` 独立划选",
            "- 详见 https://github.com/ghost0211/Braid/releases/tag/v0.8.2",
          ].join("\n"),
          downloadAndInstall: vi.fn().mockResolvedValue(undefined),
        }),
      }),
    );

    renderDialogs();
    await act(async () => {
      await useUpdaterStore.getState().checkForUpdates({ openDialog: true });
    });

    expect(screen.getByText("更新内容")).toBeTruthy();
    expect(
      screen.getByRole("heading", { level: 3, name: "桌面交互精修" }),
    ).toBeTruthy();
    expect(screen.getByText("跨面板选区隔离").tagName).toBe("STRONG");
    expect(screen.getByText("data-selection-zone").tagName).toBe("CODE");

    fireEvent.click(
      screen.getByRole("button", {
        name: "https://github.com/ghost0211/Braid/releases/tag/v0.8.2",
      }),
    );
    expect(openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/ghost0211/Braid/releases/tag/v0.8.2",
    );

    fireEvent.click(screen.getByRole("button", { name: "查看发布页" }));
    expect(openExternalUrl).toHaveBeenLastCalledWith(
      `${GITHUB_RELEASES_URL}/tag/v0.8.2`,
    );
  });
});

describe("AboutDialog", () => {
  test("shows Braid version, opens GitHub link, and triggers update check", async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    const checkUpdate = vi.fn().mockResolvedValue(null);
    setUpdaterAdapter(
      createMockAdapter({
        getCurrentVersion: async () => "0.1.0-alpha.1",
        openExternalUrl,
        checkUpdate,
      }),
    );

    renderDialogs();

    act(() => useUpdaterStore.getState().openAbout());

    await waitFor(() =>
      expect(screen.getByText("版本 v0.1.0-alpha.1")).toBeTruthy(),
    );
    expect(screen.getByAltText("Braid 图标")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "GitHub 仓库" }));
    expect(openExternalUrl).toHaveBeenCalledWith(GITHUB_REPO_URL);

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() => {
      expect(useUpdaterStore.getState().aboutOpen).toBe(false);
      expect(useUpdaterStore.getState().dialogOpen).toBe(true);
      expect(checkUpdate).toHaveBeenCalledTimes(1);
    });
  });
});
