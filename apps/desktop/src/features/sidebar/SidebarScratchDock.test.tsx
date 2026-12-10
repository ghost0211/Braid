import type { Task, Workspace } from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { TooltipProvider } from "../../components/ui";
import {
  DEFAULT_SCRATCH_PANE_HEIGHT,
  loadLayoutPrefs,
  MAX_SCRATCH_PANE_HEIGHT,
  MIN_SCRATCH_PANE_HEIGHT,
  saveLayoutPrefs,
} from "../../stores/layout-prefs";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { Sidebar } from "./Sidebar";
import { scratchGroupId } from "./task-groups";

const workspaces: Workspace[] = ["Alpha", "Beta", "Gamma"].map((name) => ({
  id: name,
  name,
  path: `D:/projects/${name}`,
  defaultProvider: null,
  isGit: false,
  pinned: false,
  archived: false,
  createdAt: 1,
}));

function makeTask(
  overrides: Partial<Task> & { id: string; title: string },
): Task {
  return {
    workspaceId: "Alpha",
    cwd: "D:/projects/Alpha",
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
    lastEventSeq: 0,
    ...overrides,
  };
}

const projectTasks: Task[] = [
  makeTask({
    id: "p-1",
    workspaceId: "Alpha",
    title: "项目任务 1",
    updatedAt: 30,
  }),
  makeTask({
    id: "p-2",
    workspaceId: "Beta",
    title: "项目任务 2",
    updatedAt: 20,
  }),
];

const scratchTasks: Task[] = Array.from({ length: 8 }, (_, index) =>
  makeTask({
    id: `scratch-${index + 1}`,
    workspaceId: SCRATCH_WORKSPACE_ID,
    cwd: "D:/scratch",
    title: `自由会话 ${index + 1}`,
    updatedAt: 100 - index,
  }),
);

function renderSidebar(options?: {
  workspaces?: Workspace[];
  tasks?: Task[];
  collapsedGroups?: string[];
}) {
  useWorkspacesStore.setState({
    workspaces: options?.workspaces ?? workspaces,
  });
  useTasksStore.setState({
    tasks: options?.tasks ?? [...projectTasks, ...scratchTasks],
  });
  useUiStore.setState({
    selectedTaskId: "p-1",
    view: "main",
    collapsedGroups: options?.collapsedGroups ?? [],
  });
  return render(
    <TooltipProvider>
      <Sidebar />
    </TooltipProvider>,
  );
}

afterEach(async () => {
  cleanup();
  localStorage.clear();
  useTasksStore.setState(useTasksStore.getInitialState());
  useWorkspacesStore.setState(useWorkspacesStore.getInitialState());
  useUiStore.setState(useUiStore.getInitialState());
  await useSettingsStore.getState().save({ locale: "zh-CN" });
});

describe("WP-84 sidebar scratch dock isolation & elastic resize", () => {
  test("isolates projects and scratch chats in two independent scroll containers and keeps batch bar below dock", () => {
    const { container } = renderSidebar();

    const projectsScroll = container.querySelector(".sidebar-projects-scroll");
    const scratchDock = screen.getByRole("region", { name: "无项目会话" });
    const scratchScroll = scratchDock.querySelector(".sidebar-scratch-scroll");
    const scratchHeader = scratchDock.querySelector(".sidebar-scratch-header");

    expect(projectsScroll).not.toBeNull();
    expect(scratchScroll).not.toBeNull();
    expect(scratchHeader).not.toBeNull();
    if (!projectsScroll) throw new Error("missing .sidebar-projects-scroll");

    // Projects live inside upper scroll container, scratch dock lives outside it.
    const alphaRegion = screen.getByRole("region", { name: "Alpha" });
    expect(projectsScroll.contains(alphaRegion)).toBe(true);
    expect(projectsScroll.contains(scratchDock)).toBe(false);
    expect(
      projectsScroll.compareDocumentPosition(scratchDock) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Header stays fixed above the inner scroll area; scratch items & expand button live inside inner scroll area.
    const toggleBtn = within(scratchDock).getByRole("button", {
      name: "无项目会话，8 个会话",
    });
    const firstScratchRow = within(scratchDock).getByRole("button", {
      name: "自由会话 1",
    });
    const expandMoreBtn = within(scratchDock).getByRole("button", {
      name: "展开其余 3 个会话",
    });
    expect(scratchHeader?.contains(toggleBtn)).toBe(true);
    expect(scratchScroll?.contains(toggleBtn)).toBe(false);
    expect(scratchScroll?.contains(firstScratchRow)).toBe(true);
    expect(scratchScroll?.contains(expandMoreBtn)).toBe(true);

    // Multi-select batch bar stays below the scratch dock.
    fireEvent.click(screen.getByRole("button", { name: "项目任务 1" }), {
      ctrlKey: true,
    });
    const batchBar = screen.getByRole("region", { name: "批量操作" });
    expect(
      scratchDock.compareDocumentPosition(batchBar) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("collapsing hides separator and inner list leaving only compact header; expanding restores 5 recent items and expand-more", () => {
    renderSidebar();

    const scratchDock = screen.getByRole("region", { name: "无项目会话" });
    const heading = within(scratchDock).getByRole("button", {
      name: "无项目会话，8 个会话",
    });

    // Expanded by default.
    expect(scratchDock.getAttribute("data-expanded")).toBe("true");
    expect(
      screen.getByRole("separator", { name: "调整无项目会话区高度" }),
    ).toBeTruthy();
    expect(scratchDock.querySelector(".sidebar-scratch-scroll")).not.toBeNull();
    expect(scratchDock.querySelectorAll(".task-row-title")).toHaveLength(5);
    expect(
      within(scratchDock).getByRole("button", { name: "展开其余 3 个会话" }),
    ).toBeTruthy();

    // Collapse to single compact row.
    fireEvent.click(heading);
    expect(scratchDock.getAttribute("data-expanded")).toBe("false");
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.queryByRole("separator", { name: "调整无项目会话区高度" }),
    ).toBeNull();
    expect(scratchDock.querySelector(".sidebar-scratch-scroll")).toBeNull();
    expect(scratchDock.querySelectorAll(".task-row-title")).toHaveLength(0);
    expect(loadLayoutPrefs().collapsedGroups).toContain(scratchGroupId);

    // Re-expand restores separator, recent 5 items, and expand-more toggle.
    fireEvent.click(heading);
    expect(scratchDock.getAttribute("data-expanded")).toBe("true");
    expect(
      screen.getByRole("separator", { name: "调整无项目会话区高度" }),
    ).toBeTruthy();
    expect(scratchDock.querySelectorAll(".task-row-title")).toHaveLength(5);
    fireEvent.click(
      within(scratchDock).getByRole("button", { name: "展开其余 3 个会话" }),
    );
    expect(scratchDock.querySelectorAll(".task-row-title")).toHaveLength(8);
    expect(
      within(scratchDock).getByRole("button", { name: "收起" }),
    ).toBeTruthy();
  });

  test("supports keyboard ArrowUp/ArrowDown/Home/End and double-click reset with CSS variable and localStorage persistence", () => {
    renderSidebar();

    const scratchDock = screen.getByRole("region", { name: "无项目会话" });
    const separator = screen.getByRole("separator", {
      name: "调整无项目会话区高度",
    });

    expect(separator.getAttribute("aria-orientation")).toBe("horizontal");
    expect(separator.getAttribute("aria-valuemin")).toBe(
      String(MIN_SCRATCH_PANE_HEIGHT),
    );
    expect(separator.getAttribute("aria-valuemax")).toBe(
      String(MAX_SCRATCH_PANE_HEIGHT),
    );
    expect(separator.getAttribute("aria-valuenow")).toBe(
      String(DEFAULT_SCRATCH_PANE_HEIGHT),
    );
    expect(separator.tabIndex).toBe(0);
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("220px");

    // ArrowUp increases by 16px.
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("236px");
    expect(separator.getAttribute("aria-valuenow")).toBe("236");
    expect(loadLayoutPrefs().scratchPaneHeight).toBe(236);

    // ArrowDown decreases by 16px twice (236 -> 220 -> 204).
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("204px");
    expect(separator.getAttribute("aria-valuenow")).toBe("204");
    expect(loadLayoutPrefs().scratchPaneHeight).toBe(204);

    // Home / End clamp strictly to [112, 420].
    fireEvent.keyDown(separator, { key: "Home" });
    fireEvent.keyDown(separator, { key: "ArrowDown" });
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("112px");
    expect(loadLayoutPrefs().scratchPaneHeight).toBe(112);

    fireEvent.keyDown(separator, { key: "End" });
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("420px");
    expect(loadLayoutPrefs().scratchPaneHeight).toBe(420);

    // Double-click resets back to 220px and persists.
    fireEvent.doubleClick(separator);
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("220px");
    expect(separator.getAttribute("aria-valuenow")).toBe("220");
    expect(loadLayoutPrefs().scratchPaneHeight).toBe(220);
  });

  test("supports pointer drag resizing with [112, 420] clamping and restores persisted height on remount", () => {
    const { unmount } = renderSidebar();

    const scratchDock = screen.getByRole("region", { name: "无项目会话" });
    const separator = screen.getByRole("separator", {
      name: "调整无项目会话区高度",
    });

    // Drag upward by 60px (220 -> 280).
    fireEvent.pointerDown(separator, { button: 0, pointerId: 1, clientY: 500 });
    expect(separator.getAttribute("data-resizing")).toBe("true");
    fireEvent.pointerMove(separator, { pointerId: 1, clientY: 440 });
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("280px");
    expect(separator.getAttribute("aria-valuenow")).toBe("280");
    fireEvent.pointerUp(separator, { pointerId: 1, clientY: 440 });
    expect(separator.getAttribute("data-resizing")).toBeNull();
    expect(loadLayoutPrefs().scratchPaneHeight).toBe(280);

    // Drag beyond min and max bounds clamps strictly.
    fireEvent.pointerDown(separator, { button: 0, pointerId: 2, clientY: 300 });
    fireEvent.pointerMove(separator, { pointerId: 2, clientY: 900 });
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("112px");
    fireEvent.pointerMove(separator, { pointerId: 2, clientY: -400 });
    expect(
      scratchDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("420px");
    fireEvent.pointerUp(separator, { pointerId: 2, clientY: -400 });
    expect(loadLayoutPrefs().scratchPaneHeight).toBe(420);

    // Remount restores persisted height.
    unmount();
    saveLayoutPrefs({ scratchPaneHeight: 312 });
    renderSidebar();
    const restoredDock = screen.getByRole("region", { name: "无项目会话" });
    expect(
      restoredDock.style.getPropertyValue("--scratch-pane-max-height"),
    ).toBe("312px");
    expect(
      screen
        .getByRole("separator", { name: "调整无项目会话区高度" })
        .getAttribute("aria-valuenow"),
    ).toBe("312");
  });

  test("keeps scratch dock visible with zero projects and renders localized English separator label", async () => {
    renderSidebar({
      workspaces: [],
      tasks: scratchTasks.slice(0, 2),
    });

    const scratchDock = screen.getByRole("region", { name: "无项目会话" });
    expect(
      within(scratchDock).getByRole("button", { name: "自由会话 1" }),
    ).toBeTruthy();
    expect(
      within(scratchDock).getByRole("button", { name: "自由会话 2" }),
    ).toBeTruthy();
    expect(screen.queryByText(/直接点上方「新聊天」/)).toBeNull();

    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });

    expect(
      screen.getByRole("separator", {
        name: "Resize project-free chats height",
      }),
    ).toBeTruthy();
  });
});
