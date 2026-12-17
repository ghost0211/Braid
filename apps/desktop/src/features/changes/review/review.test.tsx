import type { FileDiffSummary, TaskStatus } from "@braid/protocol-ts";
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
import { ToastViewport, TooltipProvider } from "../../../components/ui";
import { api } from "../../../lib/ipc";
import { useProvidersStore } from "../../../stores/providers";
import { useReviewCommentsStore } from "../../../stores/review-comments";
import { useSettingsStore } from "../../../stores/settings";
import { useTasksStore } from "../../../stores/tasks";
import {
  createTranscriptState,
  useTranscriptStore,
} from "../../../stores/transcript";
import { useUiStore } from "../../../stores/ui";
import { useWorkspacesStore } from "../../../stores/workspaces";
import { ChangesPanel } from "../ChangesPanel";
import { ReviewView } from "../ReviewView";
import {
  ancestorDirIdsForFile,
  buildReviewFileTree,
  collectDirIds,
  flattenTreeFiles,
} from "./fileTree";
import { pickNextPathAfterRevert } from "./utils";

function renderWithUi(element: ReactElement) {
  return render(
    <TooltipProvider>
      {element}
      <ToastViewport />
    </TooltipProvider>,
  );
}

async function hydrateStores() {
  await Promise.all([
    useProvidersStore.getState().load(),
    useWorkspacesStore.getState().load(),
    useTasksStore.getState().load(),
  ]);
}

function makeSummary(
  path: string,
  change: FileDiffSummary["change"],
  additions: number,
  deletions: number,
  binary = false,
): FileDiffSummary {
  return { path, change, additions, deletions, binary };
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
  HTMLElement.prototype.scrollIntoView = vi.fn();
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
    paletteOpen: false,
    sidebarMobileOpen: false,
  });
});

describe("review fileTree & utils", () => {
  test("compacts single-child directory chains, normalizes Windows/CJK paths, and preserves traversal order", () => {
    const summaries: FileDiffSummary[] = [
      makeSummary("README.md", "modified", 2, 1),
      makeSummary("src\\auth\\otp.ts", "added", 28, 0),
      makeSummary("src/auth/login.ts", "modified", 12, 3),
      makeSummary("docs/中文 目录/说明.md", "deleted", 0, 10),
    ];

    const tree = buildReviewFileTree(summaries);
    // Top-level dirs sorted before root files: docs/中文 目录, src/auth, README.md
    expect(tree.map((node) => `${node.kind}:${node.name}`)).toEqual([
      "dir:docs/中文 目录",
      "dir:src/auth",
      "file:README.md",
    ]);

    const dirIds = collectDirIds(tree);
    expect(dirIds).toEqual(["docs/中文 目录", "src/auth"]);

    const ordered = flattenTreeFiles(tree);
    expect(ordered.map((item) => item.path)).toEqual([
      "docs/中文 目录/说明.md",
      "src/auth/login.ts",
      "src\\auth\\otp.ts",
      "README.md",
    ]);

    expect(ancestorDirIdsForFile(tree, "src/auth/otp.ts")).toEqual([
      "src/auth",
    ]);
    expect(ancestorDirIdsForFile(tree, "README.md")).toEqual([]);
  });

  test("keeps parent dir uncompacted when it contains both files and subdirectories", () => {
    const summaries: FileDiffSummary[] = [
      makeSummary("src/index.ts", "modified", 1, 0),
      makeSummary("src/auth/login.ts", "modified", 5, 2),
    ];
    const tree = buildReviewFileTree(summaries);
    expect(tree).toHaveLength(1);
    const src = tree[0];
    expect(src?.kind).toBe("dir");
    if (src?.kind === "dir") {
      expect(src.name).toBe("src");
      expect(
        src.children.map((child) => `${child.kind}:${child.name}`),
      ).toEqual(["dir:auth", "file:index.ts"]);
      expect(ancestorDirIdsForFile(tree, "src/auth/login.ts")).toEqual([
        "src",
        "src/auth",
      ]);
    }
  });

  test("pickNextPathAfterRevert selects next sibling or falls back to previous", () => {
    const paths = ["a.ts", "b.ts", "c.ts"];
    expect(pickNextPathAfterRevert(paths, "b.ts", "b.ts")).toBe("c.ts");
    expect(pickNextPathAfterRevert(paths, "c.ts", "c.ts")).toBe("b.ts");
    expect(pickNextPathAfterRevert(["only.ts"], "only.ts", "only.ts")).toBe(
      null,
    );
    expect(pickNextPathAfterRevert(paths, "a.ts", "c.ts")).toBe("a.ts");
  });
});

describe("WP-35 ReviewView", () => {
  test("renders collapsible directory tree, supports folder folding, unified/split toggle, and A/M/D/R stats", async () => {
    const summaries: FileDiffSummary[] = [
      makeSummary("src/auth/login.ts", "modified", 12, 3),
      makeSummary("src/auth/otp.ts", "added", 28, 0),
      makeSummary("tests/login.spec.ts", "deleted", 0, 14),
      makeSummary(
        "src/new-name.ts",
        { renamed: { from: "src/old-name.ts" } },
        4,
        1,
      ),
    ];
    vi.spyOn(api, "diffTask").mockResolvedValue(summaries);
    vi.spyOn(api, "diffFile").mockImplementation(async (_taskId, path) => ({
      path,
      oldText: `// old ${path}\nline 1\n`,
      newText: `// new ${path}\nline 1\nline 2\n`,
      unified: "",
      binary: false,
    }));

    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().setView("review");
    });

    renderWithUi(<ReviewView />);

    const tree = await screen.findByRole("list", { name: "改动文件树" });
    expect(tree.textContent).toContain("src");
    expect(tree.textContent).toContain("auth");
    expect(tree.textContent).toContain("login.ts");
    expect(tree.textContent).toContain("otp.ts");
    expect(tree.textContent).toContain("tests");
    expect(tree.textContent).toContain("login.spec.ts");
    expect(tree.textContent).toContain("new-name.ts");

    // Collapse auth directory and confirm its children are hidden.
    const authDirBtn = within(tree).getByRole("button", { name: /auth/ });
    expect(authDirBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(authDirBtn);
    expect(authDirBtn.getAttribute("aria-expanded")).toBe("false");
    expect(
      within(tree).queryByRole("button", { name: /login\.ts/ }),
    ).toBeNull();
    expect(within(tree).queryByRole("button", { name: /otp\.ts/ })).toBeNull();

    // Expand again.
    fireEvent.click(authDirBtn);
    expect(authDirBtn.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(tree).getByRole("button", { name: /login\.ts/ }),
    ).toBeTruthy();

    // Collapse all / expand all toggle button.
    const toggleAll = screen.getByRole("button", { name: "全部折叠" });
    fireEvent.click(toggleAll);
    expect(screen.getByRole("button", { name: "全部展开" })).toBeTruthy();
    expect(
      within(tree).queryByRole("button", { name: /login\.ts/ }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(
      within(tree).getByRole("button", { name: /login\.ts/ }),
    ).toBeTruthy();

    // DiffViewer unified -> split switch.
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
  });

  test("navigates files with J/K (expanding collapsed folders), scopes with [/], and returns with Esc", async () => {
    const taskId = "task-idle-unread";
    const taskFiles = [
      makeSummary("src/auth/login.ts", "modified", 10, 2),
      makeSummary("src/auth/otp.ts", "added", 20, 0),
      makeSummary("tests/login.spec.ts", "modified", 5, 1),
    ];
    const turn1Files = [makeSummary("src/auth/login.ts", "modified", 6, 1)];
    const turn2Files = [makeSummary("tests/login.spec.ts", "modified", 5, 1)];

    // Seed two turns in transcript store so [/] cycles 整个任务 -> 第 1 轮 -> 第 2 轮.
    const seededTranscript = {
      ...createTranscriptState(taskId),
      ready: true,
      turns: [
        {
          id: "turn-1",
          startedAt: 1000,
          completedAt: 2000,
          stopReason: "endTurn" as const,
          usage: null,
          durationMs: 1000,
        },
        {
          id: "turn-2",
          startedAt: 3000,
          completedAt: 4000,
          stopReason: "endTurn" as const,
          usage: null,
          durationMs: 1000,
        },
      ],
    };
    act(() => {
      useTranscriptStore.setState((store) => ({
        tasks: { ...store.tasks, [taskId]: seededTranscript },
      }));
    });

    vi.spyOn(api, "diffTask").mockResolvedValue(taskFiles);
    const diffTurnSpy = vi
      .spyOn(api, "diffTurn")
      .mockImplementation(async (_id, turnId) =>
        turnId === "turn-1" ? turn1Files : turn2Files,
      );
    vi.spyOn(api, "diffFile").mockImplementation(async (_id, path) => ({
      path,
      oldText: "old\n",
      newText: `new ${path}\n`,
      unified: "",
      binary: false,
    }));

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().setView("review");
    });

    renderWithUi(<ReviewView />);

    const tree = await screen.findByRole("list", { name: "改动文件树" });
    await waitFor(() => {
      expect(
        within(tree)
          .getByRole("button", { name: /login\.ts/ })
          .getAttribute("aria-current"),
      ).toBe("true");
    });

    // J moves to otp.ts, J again moves to tests/login.spec.ts.
    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => {
      expect(
        within(tree)
          .getByRole("button", { name: /otp\.ts/ })
          .getAttribute("aria-current"),
      ).toBe("true");
    });

    // Collapse tests dir, then press J -> auto-expands tests dir and selects login.spec.ts.
    const testsDirBtn = within(tree).getByRole("button", { name: /tests/ });
    fireEvent.click(testsDirBtn);
    expect(testsDirBtn.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(window, { key: "J" });
    await waitFor(() => {
      expect(testsDirBtn.getAttribute("aria-expanded")).toBe("true");
      expect(
        within(tree)
          .getByRole("button", { name: /login\.spec\.ts/ })
          .getAttribute("aria-current"),
      ).toBe("true");
    });

    // K moves back to otp.ts.
    fireEvent.keyDown(window, { key: "k" });
    await waitFor(() => {
      expect(
        within(tree)
          .getByRole("button", { name: /otp\.ts/ })
          .getAttribute("aria-current"),
      ).toBe("true");
    });

    // ] switches from 整个任务 -> 第 1 轮 -> 第 2 轮; [ switches back.
    fireEvent.keyDown(window, { key: "]" });
    await waitFor(() => {
      expect(diffTurnSpy).toHaveBeenCalledWith(taskId, "turn-1");
      expect(
        screen.getByRole("combobox", { name: "改动范围" }).textContent,
      ).toContain("第 1 轮");
    });

    fireEvent.keyDown(window, { key: "]" });
    await waitFor(() => {
      expect(diffTurnSpy).toHaveBeenCalledWith(taskId, "turn-2");
      expect(
        screen.getByRole("combobox", { name: "改动范围" }).textContent,
      ).toContain("第 2 轮");
    });

    fireEvent.keyDown(window, { key: "[" });
    await waitFor(() => {
      expect(
        screen.getByRole("combobox", { name: "改动范围" }).textContent,
      ).toContain("第 1 轮");
    });

    fireEvent.keyDown(window, { key: "[" });
    await waitFor(() => {
      expect(
        screen.getByRole("combobox", { name: "改动范围" }).textContent,
      ).toContain("整个任务");
    });

    // Esc returns to main view.
    expect(useUiStore.getState().view).toBe("review");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useUiStore.getState().view).toBe("main");
  });

  test("ignores J/K/[/]/Esc when confirm dialog, palette, or text input is active", async () => {
    const taskId = "task-idle-unread";
    vi.spyOn(api, "diffTask").mockResolvedValue([
      makeSummary("src/a.ts", "modified", 8, 2),
      makeSummary("src/b.ts", "added", 15, 0),
    ]);
    vi.spyOn(api, "diffFile").mockResolvedValue({
      path: "src/a.ts",
      oldText: "old",
      newText: "new",
      unified: "",
      binary: false,
    });

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().setView("review");
    });

    renderWithUi(
      <div>
        <input aria-label="外部输入框" />
        <ReviewView />
      </div>,
    );

    const tree = await screen.findByRole("list", { name: "改动文件树" });
    await waitFor(() => {
      expect(
        within(tree)
          .getByRole("button", { name: /a\.ts/ })
          .getAttribute("aria-current"),
      ).toBe("true");
    });

    // 1. Focus in text input suppresses J and Esc.
    const externalInput = screen.getByRole("textbox", { name: "外部输入框" });
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "j" });
    fireEvent.keyDown(externalInput, { key: "Escape" });
    expect(useUiStore.getState().view).toBe("review");
    expect(
      within(tree)
        .getByRole("button", { name: /a\.ts/ })
        .getAttribute("aria-current"),
    ).toBe("true");

    // 2. Open command palette flag suppresses Esc and J.
    act(() => {
      useUiStore.getState().setPaletteOpen(true);
    });
    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useUiStore.getState().view).toBe("review");
    act(() => {
      useUiStore.getState().setPaletteOpen(false);
    });

    // 3. Open revert confirm dialog suppresses J and Esc (Esc closes dialog only, stays in review).
    fireEvent.click(screen.getByRole("button", { name: "回滚此文件" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("src/a.ts");
    expect(dialog.textContent).toContain("+8");
    expect(dialog.textContent).toContain("−2");

    fireEvent.keyDown(window, { key: "j" });
    expect(
      within(tree)
        .getByRole("button", { name: /a\.ts/, hidden: true })
        .getAttribute("aria-current"),
    ).toBe("true");

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(useUiStore.getState().view).toBe("review");
    expect(
      within(tree)
        .getByRole("button", { name: /a\.ts/ })
        .getAttribute("aria-current"),
    ).toBe("true");
  });

  test("ReviewView blocks non-Git rollback in both toolbar and tree", async () => {
    const { tasks } = useTasksStore.getState();
    useTasksStore.setState({
      tasks: tasks.map((task) => ({ ...task, worktree: null })),
    });
    const { workspaces } = useWorkspacesStore.getState();
    useWorkspacesStore.setState({
      workspaces: workspaces.map((ws) => ({ ...ws, isGit: false })),
    });
    try {
      vi.spyOn(api, "diffTask").mockResolvedValue([
        makeSummary("login.ts", "modified", 1, 1),
      ]);
      useUiStore.getState().selectTask("task-idle-unread");
      renderWithUi(<ReviewView />);
      await screen.findByRole("button", { name: /login\.ts/ });
      const buttons = screen.getAllByRole<HTMLButtonElement>("button", {
        name: /回滚/,
      });
      expect(buttons.length).toBeGreaterThanOrEqual(2);
      for (const button of buttons) expect(button.disabled).toBe(true);
    } finally {
      useTasksStore.setState({ tasks });
      useWorkspacesStore.setState({ workspaces });
    }
  });

  test("confirms revert in ReviewView, calls fileRevert, refreshes list, and advances selection", async () => {
    const taskId = "task-idle-unread";
    let currentFiles: FileDiffSummary[] = [
      makeSummary("src/auth/login.ts", "modified", 12, 4),
      makeSummary("src/auth/otp.ts", "added", 28, 0),
    ];

    vi.spyOn(api, "diffTask").mockImplementation(async () => [...currentFiles]);
    vi.spyOn(api, "diffFile").mockImplementation(async (_id, path) => ({
      path,
      oldText: "old",
      newText: `new ${path}`,
      unified: "",
      binary: false,
    }));
    const revertSpy = vi
      .spyOn(api, "fileRevert")
      .mockImplementation(async (_id, path) => {
        currentFiles = currentFiles.filter((item) => item.path !== path);
      });

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().setView("review");
    });

    renderWithUi(<ReviewView />);

    const tree = await screen.findByRole("list", { name: "改动文件树" });
    await waitFor(() => {
      expect(
        within(tree)
          .getByRole("button", { name: /login\.ts/ })
          .getAttribute("aria-current"),
      ).toBe("true");
    });

    // Click header revert button -> verify dialog shows path & +12 / −4.
    fireEvent.click(screen.getByRole("button", { name: "回滚此文件" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("src/auth/login.ts");
    expect(dialog.textContent).toContain("+12");
    expect(dialog.textContent).toContain("−4");

    fireEvent.click(within(dialog).getByRole("button", { name: "确认回滚" }));

    await waitFor(() => {
      expect(revertSpy).toHaveBeenCalledWith(taskId, "src/auth/login.ts");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(
        within(tree).queryByRole("button", { name: /login\.ts/ }),
      ).toBeNull();
      expect(
        within(tree)
          .getByRole("button", { name: /otp\.ts/ })
          .getAttribute("aria-current"),
      ).toBe("true");
    });
  });

  test.each<TaskStatus>(["running", "starting", "awaitingApproval"])(
    "disables revert buttons in both ReviewView and ChangesPanel when task status is %s",
    async (activeStatus) => {
      const baseTask = useTasksStore
        .getState()
        .tasks.find((item) => item.id === "task-idle-unread");
      expect(baseTask).toBeTruthy();
      if (!baseTask) return;

      const activeTask = {
        ...baseTask,
        id: `task-active-${activeStatus}`,
        status: activeStatus,
      };
      act(() => {
        useTasksStore.getState().upsert(activeTask);
        useUiStore.getState().selectTask(activeTask.id);
        useUiStore.getState().openRightPanel("changes");
      });

      vi.spyOn(api, "diffTask").mockResolvedValue([
        makeSummary("src/auth/login.ts", "modified", 6, 2),
      ]);
      vi.spyOn(api, "diffFile").mockResolvedValue({
        path: "src/auth/login.ts",
        oldText: "old",
        newText: "new",
        unified: "",
        binary: false,
      });

      const { unmount } = renderWithUi(<ChangesPanel />);
      const fileList = await screen.findByRole("list", {
        name: "改动文件列表",
      });
      const panelRevertBtn = within(fileList).getByRole("button", {
        name: /回滚此文件/,
      });
      expect(panelRevertBtn.hasAttribute("disabled")).toBe(true);
      unmount();

      act(() => {
        useUiStore.getState().setView("review");
      });
      renderWithUi(<ReviewView />);
      await screen.findByRole("list", { name: "改动文件树" });

      const headerRevertBtn = screen.getByRole("button", {
        name: "回滚此文件",
      });
      expect(headerRevertBtn.hasAttribute("disabled")).toBe(true);
    },
  );

  test("ChangesPanel row hover revert confirms, shows lost lines, calls fileRevert, and refreshes list", async () => {
    const taskId = "task-idle-unread";
    let currentFiles: FileDiffSummary[] = [
      makeSummary("src/auth/otp.ts", "added", 28, 0),
      makeSummary("src/auth/login.ts", "modified", 12, 1),
    ];
    vi.spyOn(api, "diffTask").mockImplementation(async () => [...currentFiles]);
    vi.spyOn(api, "diffFile").mockImplementation(async (_id, path) => ({
      path,
      oldText: "",
      newText: `content ${path}`,
      unified: "",
      binary: false,
    }));
    const revertSpy = vi
      .spyOn(api, "fileRevert")
      .mockImplementation(async (_id, path) => {
        currentFiles = currentFiles.filter((item) => item.path !== path);
      });

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().openRightPanel("changes");
    });

    renderWithUi(<ChangesPanel />);

    const fileList = await screen.findByRole("list", { name: "改动文件列表" });
    const rows = within(fileList).getAllByRole("listitem");
    expect(rows).toHaveLength(2);

    const firstRowRevertBtn = within(rows[0]).getByRole("button", {
      name: "回滚此文件",
    });
    fireEvent.click(firstRowRevertBtn);

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("src/auth/otp.ts");
    expect(dialog.textContent).toContain("+28");
    expect(dialog.textContent).toContain("−0");
    expect(dialog.textContent).toContain("删除");

    fireEvent.click(within(dialog).getByRole("button", { name: "确认回滚" }));

    await waitFor(() => {
      expect(revertSpy).toHaveBeenCalledWith(taskId, "src/auth/otp.ts");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(within(fileList).getAllByRole("listitem")).toHaveLength(1);
      expect(fileList.textContent).not.toContain("src/auth/otp.ts");
      expect(fileList.textContent).toContain("src/auth/login.ts");
    });
  });

  test("shows error alert and keeps dialog open when fileRevert fails", async () => {
    const taskId = "task-idle-unread";
    vi.spyOn(api, "diffTask").mockResolvedValue([
      makeSummary("src/auth/login.ts", "modified", 4, 2),
    ]);
    vi.spyOn(api, "diffFile").mockResolvedValue({
      path: "src/auth/login.ts",
      oldText: "old",
      newText: "new",
      unified: "",
      binary: false,
    });
    vi.spyOn(api, "fileRevert").mockRejectedValue({
      code: "conflict",
      message: "Cannot revert file while task is active",
    });

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().setView("review");
    });

    renderWithUi(<ReviewView />);
    await screen.findByRole("list", { name: "改动文件树" });

    fireEvent.click(screen.getByRole("button", { name: "回滚此文件" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认回滚" }));

    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Cannot revert file while task is active",
      );
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  test("ReviewView reads settings.defaultDiffMode and writes back on unified/split switch", async () => {
    await useSettingsStore.getState().save({ defaultDiffMode: "split" });
    vi.spyOn(api, "diffTask").mockResolvedValue([
      makeSummary("src/auth/login.ts", "modified", 4, 2),
    ]);
    vi.spyOn(api, "diffFile").mockResolvedValue({
      path: "src/auth/login.ts",
      oldText: "old line\n",
      newText: "new line\n",
      unified: "",
      binary: false,
    });

    act(() => {
      useUiStore.getState().selectTask("task-idle-unread");
      useUiStore.getState().setView("review");
    });

    const first = renderWithUi(<ReviewView />);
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
    first.unmount();

    renderWithUi(<ReviewView />);
    await waitFor(() => {
      expect(
        document.querySelector(".diff-viewer")?.getAttribute("data-mode"),
      ).toBe("unified");
    });
  });

  test("WP-100: ReviewView adds inline comments, updates tree badges, guards Esc, and returns to send", async () => {
    const taskId = "task-idle-unread";
    vi.spyOn(api, "diffTask").mockResolvedValue([
      makeSummary("src/auth/login.ts", "modified", 6, 2),
      makeSummary("src/auth/otp.ts", "added", 12, 0),
    ]);
    vi.spyOn(api, "diffFile").mockImplementation(async (_id, path) => ({
      path,
      oldText: "line 1\nline 2 old\n",
      newText: "line 1\nline 2 new\nline 3 new\n",
      unified: "",
      binary: false,
    }));

    act(() => {
      useUiStore.getState().selectTask(taskId);
      useUiStore.getState().setView("review");
    });

    renderWithUi(<ReviewView />);

    const tree = await screen.findByRole("list", { name: "改动文件树" });
    await waitFor(() => {
      expect(
        document.querySelector(".diff-viewer .cm-review-trigger"),
      ).toBeTruthy();
    });

    // Open InlineCommentBar -> Escape closes bar without exiting ReviewView
    fireEvent.click(
      screen.getByRole("button", { name: "批注第 2 行", hidden: true }),
    );
    await screen.findByRole("textbox", { name: "行内批注内容" });
    const cancelBtn = screen.getByRole("button", { name: "取消" });
    cancelBtn.focus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "行内批注内容" })).toBeNull();
    expect(useUiStore.getState().view).toBe("review");

    // Add comment on login.ts
    fireEvent.click(
      screen.getByRole("button", { name: "批注第 2 行", hidden: true }),
    );
    const input1 = await screen.findByRole("textbox", { name: "行内批注内容" });
    fireEvent.change(input1, { target: { value: "这里需要处理空 token" } });
    fireEvent.keyDown(input1, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(screen.getByText("1 条待发批注")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "带着 1 条批注返回发送" }),
      ).toBeTruthy();
      const loginBtn = within(tree).getByRole("button", {
        name: /login\.ts/,
      });
      expect(
        within(loginBtn).getByText("1", {
          selector: ".changes-comment-badge span",
        }),
      ).toBeTruthy();
    });

    // Switch to otp.ts and add second comment
    fireEvent.click(within(tree).getByRole("button", { name: /otp\.ts/ }));
    await waitFor(() => {
      expect(document.querySelector(".review-diff-path")?.textContent).toBe(
        "src/auth/otp.ts",
      );
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "批注第 3 行", hidden: true }),
    );
    const input2 = await screen.findByRole("textbox", { name: "行内批注内容" });
    fireEvent.change(input2, { target: { value: "补充单测覆盖" } });
    fireEvent.click(screen.getByRole("button", { name: "保存批注" }));

    await waitFor(() => {
      expect(screen.getByText("2 条待发批注")).toBeTruthy();
      const sendBackBtn = screen.getByRole("button", {
        name: "带着 2 条批注返回发送",
      });
      expect(sendBackBtn).toBeTruthy();
      fireEvent.click(sendBackBtn);
    });

    expect(useUiStore.getState().view).toBe("main");
    expect(useReviewCommentsStore.getState().byTask[taskId]).toHaveLength(2);
  });
});
