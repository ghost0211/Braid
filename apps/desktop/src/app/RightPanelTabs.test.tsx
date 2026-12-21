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
import { Tabs, TooltipProvider } from "../components/ui";
import { api } from "../lib/ipc";
import { createSeedState } from "../lib/ipc/mock/seed";
import { useProvidersStore } from "../stores/providers";
import { useSettingsStore } from "../stores/settings";
import { useTasksStore } from "../stores/tasks";
import {
  applySequentialEvents,
  createTranscriptState,
  useTranscriptStore,
} from "../stores/transcript";
import { type RightTab, useUiStore } from "../stores/ui";
import { SCRATCH_WORKSPACE_ID, useWorkspacesStore } from "../stores/workspaces";
import { AppShell } from "./AppShell";
import {
  computeVisibleRightTabs,
  RIGHT_PANEL_TABS,
  RightPanelTabs,
} from "./RightPanelTabs";

const TAB_WIDTHS: Record<RightTab, number> = {
  changes: 68,
  artifacts: 66,
  plan: 40,
  files: 42,
  preview: 58,
  terminal: 66,
  info: 38,
};

function makeRect(width: number, height = 32): DOMRect {
  return {
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  };
}

describe("computeVisibleRightTabs", () => {
  test("shows all 7 tabs with empty overflow when width is sufficient", () => {
    // Total tabs width with 2px gap: 68+66+40+42+58+66+38 + 6*2 = 390px
    const result = computeVisibleRightTabs(
      RIGHT_PANEL_TABS,
      TAB_WIDTHS,
      420,
      28,
      "changes",
      2,
    );
    expect(result).toEqual({
      visibleTabs: [...RIGHT_PANEL_TABS],
      overflowTabs: [],
    });
  });

  test("falls back to all tabs when availableWidth or measured widths are 0", () => {
    expect(
      computeVisibleRightTabs(RIGHT_PANEL_TABS, TAB_WIDTHS, 0, 28, "changes"),
    ).toEqual({
      visibleTabs: [...RIGHT_PANEL_TABS],
      overflowTabs: [],
    });

    expect(
      computeVisibleRightTabs(
        RIGHT_PANEL_TABS,
        { ...TAB_WIDTHS, info: 0 },
        260,
        28,
        "changes",
      ),
    ).toEqual({
      visibleTabs: [...RIGHT_PANEL_TABS],
      overflowTabs: [],
    });
  });

  test("collapses overflowing trailing tabs at narrow panel widths (~330px)", () => {
    // 330px panel -> availableWidth ~280px, overflow budget = 280 - 28 - 2 = 250px
    // changes(68) + 2 + artifacts(66) + 2 + plan(40) + 2 + files(42) = 222px <= 250px
    // + preview(58) -> 282px > 250px
    const result = computeVisibleRightTabs(
      RIGHT_PANEL_TABS,
      TAB_WIDTHS,
      280,
      28,
      "changes",
      2,
    );
    expect(result).toEqual({
      visibleTabs: ["changes", "artifacts", "plan", "files"],
      overflowTabs: ["preview", "terminal", "info"],
    });
  });

  test("keeps activeTab visible when activeTab is collapsed and moves displaced trailing tabs to overflow in order", () => {
    // With availableWidth = 280 -> budget = 250px:
    // changes(68) + 2 + artifacts(66) + 2 + plan(40) + 2 + files(42) + 2 + info(38) = 262 > 250
    // Evicting files(42): changes + artifacts + plan + info = 218 <= 250
    const infoActive = computeVisibleRightTabs(
      RIGHT_PANEL_TABS,
      TAB_WIDTHS,
      280,
      28,
      "info",
      2,
    );
    expect(infoActive).toEqual({
      visibleTabs: ["changes", "artifacts", "plan", "info"],
      overflowTabs: ["files", "preview", "terminal"],
    });

    // Preview active tab ("preview", 58px):
    // changes + artifacts + plan + preview = 68+2+66+2+40+2+58 = 238 <= 250
    const previewActive = computeVisibleRightTabs(
      RIGHT_PANEL_TABS,
      TAB_WIDTHS,
      280,
      28,
      "preview",
      2,
    );
    expect(previewActive).toEqual({
      visibleTabs: ["changes", "artifacts", "plan", "preview"],
      overflowTabs: ["files", "terminal", "info"],
    });

    // Wider active tab ("terminal", 66px):
    // changes + artifacts + plan + terminal = 68+2+66+2+40+2+66 = 246 <= 250
    const terminalActive = computeVisibleRightTabs(
      RIGHT_PANEL_TABS,
      TAB_WIDTHS,
      280,
      28,
      "terminal",
      2,
    );
    expect(terminalActive).toEqual({
      visibleTabs: ["changes", "artifacts", "plan", "terminal"],
      overflowTabs: ["files", "preview", "info"],
    });
  });

  test("guarantees activeTab stays visible even at extremely narrow widths and restores all tabs when widened", () => {
    const extreme = computeVisibleRightTabs(
      RIGHT_PANEL_TABS,
      TAB_WIDTHS,
      60,
      28,
      "info",
      2,
    );
    expect(extreme).toEqual({
      visibleTabs: ["info"],
      overflowTabs: [
        "changes",
        "artifacts",
        "plan",
        "files",
        "preview",
        "terminal",
      ],
    });

    const restored = computeVisibleRightTabs(
      RIGHT_PANEL_TABS,
      TAB_WIDTHS,
      410,
      28,
      "info",
      2,
    );
    expect(restored).toEqual({
      visibleTabs: [...RIGHT_PANEL_TABS],
      overflowTabs: [],
    });
  });
});

function RightPanelTabsHarness({ onClosePanel }: { onClosePanel: () => void }) {
  const activeTab = useUiStore((s) => s.rightTab);
  const setActiveTab = (tab: RightTab) =>
    useUiStore.getState().openRightPanel(tab);
  return (
    <TooltipProvider>
      <Tabs.Root
        value={activeTab}
        onValueChange={(tab) => setActiveTab(tab as RightTab)}
      >
        <RightPanelTabs
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          onClosePanel={onClosePanel}
        />
      </Tabs.Root>
    </TooltipProvider>
  );
}

describe("RightPanelTabs interactive overflow behavior", () => {
  let toolbarWidth = 328;
  let resizeCallbacks: ResizeObserverCallback[] = [];

  function triggerResize(nextToolbarWidth: number) {
    toolbarWidth = nextToolbarWidth;
    act(() => {
      for (const callback of resizeCallbacks) {
        callback([], {} as ResizeObserver);
      }
    });
  }

  beforeEach(async () => {
    localStorage.clear();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    toolbarWidth = 328;
    resizeCallbacks = [];

    vi.stubGlobal(
      "ResizeObserver",
      class {
        private callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
          resizeCallbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {
          resizeCallbacks = resizeCallbacks.filter(
            (cb) => cb !== this.callback,
          );
        }
      },
    );

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("right-toolbar")) {
          return makeRect(toolbarWidth, 44);
        }
        const measureTab = this.dataset.measureTab as RightTab | undefined;
        if (measureTab && measureTab in TAB_WIDTHS) {
          return makeRect(TAB_WIDTHS[measureTab], 26);
        }
        if (this.classList.contains("ui-icon-button")) {
          return makeRect(28, 26);
        }
        if (this.classList.contains("conversation-scroll")) {
          return makeRect(800, 600);
        }
        return makeRect(0, 0);
      },
    );

    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  test("collapses overflow tabs into dropdown, promotes selected Info tab, restores on widen, and keeps close clickable", async () => {
    const onClosePanel = vi.fn();

    useUiStore.setState({ rightTab: "changes", rightPanelOpen: true });
    // Narrow toolbar: 312px -> availableWidth = 312 - 28 - 4 = 280px (tabs need 330px)
    toolbarWidth = 312;

    render(<RightPanelTabsHarness onClosePanel={onClosePanel} />);

    const tablist = screen.getByRole("tablist", { name: "任务详情选项卡" });
    const inlineTabs = within(tablist)
      .getAllByRole("tab")
      .map((el) => el.textContent);
    expect(inlineTabs).toEqual(["变更", "产物", "计划", "文件"]);

    const closeBtn = screen.getByRole("button", { name: "关闭右面板" });
    expect(closeBtn).toBeTruthy();

    const moreBtn = screen.getByRole("button", { name: "更多面板标签" });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(moreBtn);

    const previewItem = await screen.findByRole("menuitem", {
      name: "预览",
    });
    const terminalItem = screen.getByRole("menuitem", {
      name: "终端",
    });
    const infoItem = screen.getByRole("menuitem", { name: "信息" });
    expect(previewItem).toBeTruthy();
    expect(terminalItem).toBeTruthy();
    expect(infoItem).toBeTruthy();

    // Selecting Info promotes Info into visible tabs and moves Files into overflow menu.
    fireEvent.click(infoItem);
    await waitFor(() => {
      const nextTabs = within(tablist)
        .getAllByRole("tab")
        .map((el) => el.textContent);
      expect(nextTabs).toEqual(["变更", "产物", "计划", "信息"]);
    });
    expect(
      within(tablist)
        .getByRole("tab", { name: "信息" })
        .getAttribute("aria-selected"),
    ).toBe("true");

    // Re-opening overflow menu now contains Files, Preview, and Terminal.
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(moreBtn);
    expect(await screen.findByRole("menuitem", { name: "文件" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "预览" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "终端" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // Widening toolbar restores all 7 tabs and removes the overflow button.
    triggerResize(460);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "更多面板标签" })).toBeNull();
    });
    expect(
      within(tablist)
        .getAllByRole("tab")
        .map((el) => el.textContent),
    ).toEqual(["变更", "产物", "计划", "文件", "预览", "终端", "信息"]);

    // Switching locale to English updates every tab label live.
    await act(async () => {
      await useSettingsStore.getState().setLocale("en");
    });
    expect(
      within(screen.getByRole("tablist", { name: "Task detail tabs" }))
        .getAllByRole("tab")
        .map((el) => el.textContent),
    ).toEqual([
      "Changes",
      "Artifacts",
      "Plan",
      "Files",
      "Preview",
      "Terminal",
      "Info",
    ]);

    // Close button stays pinned and clickable throughout.
    fireEvent.click(screen.getByRole("button", { name: "Close right panel" }));
    expect(onClosePanel).toHaveBeenCalledTimes(1);
  });

  test("selecting Info from overflow menu inside AppShell switches directly to InfoPanel and keeps close working", async () => {
    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: structuredClone(seed.tasks),
      ready: true,
    });
    await useProvidersStore.getState().load();
    useUiStore.setState({
      view: "main",
      selectedTaskId: seed.tasks[0]?.id ?? null,
      rightPanelOpen: true,
      rightTab: "changes",
    });

    toolbarWidth = 312;
    render(
      <TooltipProvider>
        <AppShell ipc="mock" />
      </TooltipProvider>,
    );

    const rightPanel = screen.getByRole("complementary", { name: "任务详情" });
    const moreBtn = within(rightPanel).getByRole("button", {
      name: "更多面板标签",
    });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(moreBtn);

    fireEvent.click(await screen.findByRole("menuitem", { name: "信息" }));

    await waitFor(() => {
      expect(useUiStore.getState().rightTab).toBe("info");
      expect(
        within(rightPanel).getByRole("tab", { name: "信息" }),
      ).toBeTruthy();
      expect(within(rightPanel).getByText("会话 ID")).toBeTruthy();
    });

    const closeBtn = within(rightPanel).getByRole("button", {
      name: "关闭右面板",
    });
    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(useUiStore.getState().rightPanelOpen).toBe(false);
    });
  });

  test("selecting Preview from overflow menu inside AppShell mounts PreviewPanel", async () => {
    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: structuredClone(seed.tasks),
      ready: true,
    });
    await useProvidersStore.getState().load();
    useUiStore.setState({
      view: "main",
      selectedTaskId: seed.tasks[0]?.id ?? null,
      rightPanelOpen: true,
      rightTab: "changes",
    });

    toolbarWidth = 312;
    render(
      <TooltipProvider>
        <AppShell ipc="mock" />
      </TooltipProvider>,
    );

    const rightPanel = screen.getByRole("complementary", { name: "任务详情" });
    const moreBtn = within(rightPanel).getByRole("button", {
      name: "更多面板标签",
    });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(moreBtn);

    fireEvent.click(await screen.findByRole("menuitem", { name: "预览" }));

    await waitFor(() => {
      expect(useUiStore.getState().rightTab).toBe("preview");
      expect(
        within(rightPanel).getByRole("tab", { name: "预览" }),
      ).toBeTruthy();
      expect(
        within(rightPanel).getByRole("textbox", { name: "预览地址栏" }),
      ).toBeTruthy();
    });
  });

  test("scratch task opens right panel on linked document click without Changes tab and toggles cleanly", async () => {
    const seed = createSeedState();
    const scratchTask = {
      ...seed.tasks[0],
      id: "task-scratch-link-e2e",
      workspaceId: SCRATCH_WORKSPACE_ID,
      title: "Custom Git Management Tool Proposal",
      cwd: "C:\\Users\\demo\\AppData\\Roaming\\Braid\\scratch",
      worktree: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
      lastEventSeq: 2,
    };

    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: [...structuredClone(seed.tasks), scratchTask],
      ready: true,
    });
    await useProvidersStore.getState().load();

    const prevTranscripts = useTranscriptStore.getState().tasks;
    const origClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return 600;
      },
    });
    const events = [
      {
        taskId: scratchTask.id,
        seq: 1,
        ts: Date.now(),
        turnId: "turn-1",
        event: {
          type: "messageDelta" as const,
          itemId: "msg-scratch-link",
          text: "技术方案和命名建议已写好，见 [git-client-proposal.md](git-client-proposal.md)。",
        },
      },
      {
        taskId: scratchTask.id,
        seq: 2,
        ts: Date.now(),
        turnId: "turn-1",
        event: {
          type: "messageDone" as const,
          itemId: "msg-scratch-link",
        },
      },
    ];
    const folded = applySequentialEvents(
      createTranscriptState(scratchTask.id),
      events,
    );
    useTranscriptStore.setState((state) => ({
      tasks: {
        ...state.tasks,
        [scratchTask.id]: {
          ...folded,
          loading: false,
          ready: true,
          error: null,
        },
      },
    }));

    const proposalMd = "# Tine 技术方案\n\n基于 Tauri 2 + Rust。";
    const fileReadSpy = vi
      .spyOn(api, "fileRead")
      .mockImplementation(async (_taskId, path) => {
        if (path === "git-client-proposal.md") {
          return {
            path,
            size: proposalMd.length,
            binary: false,
            text: proposalMd,
          };
        }
        throw { code: "not_found", message: `File '${path}' not found` };
      });
    vi.spyOn(api, "taskEvents").mockResolvedValue(events);
    vi.spyOn(api, "diffTask").mockResolvedValue([]);

    useUiStore.setState({
      view: "main",
      selectedTaskId: scratchTask.id,
      rightPanelOpen: false,
      rightTab: "changes",
      rightPanelPayload: undefined,
    });

    toolbarWidth = 520;
    try {
      render(
        <TooltipProvider>
          <AppShell ipc="mock" />
        </TooltipProvider>,
      );

      expect(
        screen.queryByRole("complementary", { name: "任务详情" }),
      ).toBeNull();

      // Clicking a linked markdown document inside the scratch reply opens Files in the right panel.
      const linkBtn = await screen.findByRole("button", {
        name: "git-client-proposal.md",
      });
      fireEvent.click(linkBtn);

      const rightPanel = await screen.findByRole("complementary", {
        name: "任务详情",
      });
      expect(
        within(rightPanel).queryByRole("tab", { name: "变更" }),
      ).toBeNull();
      expect(
        within(rightPanel).getByRole("tab", { name: "产物" }),
      ).toBeTruthy();
      expect(
        within(rightPanel).getByRole("tab", { name: "文件" }),
      ).toBeTruthy();
      expect(
        await within(rightPanel).findByRole("heading", {
          name: "Tine 技术方案",
        }),
      ).toBeTruthy();
      expect(fileReadSpy).toHaveBeenCalledWith(
        scratchTask.id,
        "git-client-proposal.md",
      );

      // Closing and reopening with rightTab reset to "changes" maps to "artifacts" on scratch tasks.
      fireEvent.click(
        within(rightPanel).getByRole("button", { name: "关闭右面板" }),
      );
      await waitFor(() => {
        expect(
          screen.queryByRole("complementary", { name: "任务详情" }),
        ).toBeNull();
      });

      act(() => {
        useUiStore.setState({
          rightTab: "changes",
          rightPanelPayload: undefined,
        });
      });
      fireEvent.click(screen.getByRole("button", { name: "切换右面板" }));

      const reopened = await screen.findByRole("complementary", {
        name: "任务详情",
      });
      expect(within(reopened).queryByRole("tab", { name: "变更" })).toBeNull();
      expect(
        within(reopened)
          .getByRole("tab", { name: "产物" })
          .getAttribute("aria-selected"),
      ).toBe("true");
    } finally {
      if (origClientHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "clientHeight",
          origClientHeight,
        );
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number })
          .clientHeight;
      }
      useTranscriptStore.setState({ tasks: prevTranscripts });
    }
  });
});
