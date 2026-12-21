import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { ArrowLeft, CalendarClock, Columns2, Plus } from "lucide-react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BoardView } from "../../features/board/BoardView";
import { CompareLauncher } from "../../features/compare/CompareLauncher";
import { CompareSidebar } from "../../features/compare/CompareSidebar";
import { ScheduleSidebar } from "../../features/schedules/ScheduleSidebar";
import { SchedulesView } from "../../features/schedules/SchedulesView";
import { Sidebar } from "../../features/sidebar/Sidebar";
import { UsageDashboardView } from "../../features/usage/UsageDashboardView";
import { WorkflowLauncher } from "../../features/workflows/WorkflowLauncher";
import { WorkflowSidebar } from "../../features/workflows/WorkflowsView";
import { createSeedState } from "../../lib/ipc/mock/seed";
import { useCompareStore } from "../../stores/compare";
import { useProvidersStore } from "../../stores/providers";
import { useSchedulesStore } from "../../stores/schedules";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkflowsStore } from "../../stores/workflows";
import { useWorkspacesStore } from "../../stores/workspaces";
import { Button, IconButton, TooltipProvider } from "./controls";
import { SecondarySidebar } from "./SecondarySidebar";
import { WorkspaceHeader } from "./WorkspaceHeader";

async function readLocalText(relativePath: string): Promise<string> {
  const modName = "node:fs";
  const fsMod = (await import(/* @vite-ignore */ modName)) as {
    readFileSync(url: URL, encoding: string): string;
  };
  return fsMod.readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

function stubDomApis() {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

describe("WorkspaceHeader component", () => {
  afterEach(() => {
    cleanup();
  });

  test("renders semantic header and h1 with icon, leading control, meta, actions, and subbar", () => {
    const onBack = vi.fn();
    const onAction = vi.fn();

    const { container } = render(
      <TooltipProvider>
        <WorkspaceHeader
          className="custom-header"
          icon={<Columns2 size={16} />}
          leading={
            <IconButton label="返回上级" onClick={onBack}>
              <ArrowLeft size={15} aria-hidden="true" />
            </IconButton>
          }
          title="多 Agent 对比"
          titleId="cmp-title"
          meta={<span data-testid="meta-pill">进行中</span>}
          actions={
            <Button variant="primary" onClick={onAction}>
              <Plus size={14} aria-hidden="true" />
              <span>新建</span>
            </Button>
          }
          subbar={<div data-testid="header-subbar">对比提示词预览</div>}
        />
      </TooltipProvider>,
    );

    const header = container.querySelector("header.ui-workspace-header");
    expect(header).not.toBeNull();
    expect(header?.classList.contains("custom-header")).toBe(true);

    const heading = screen.getByRole("heading", {
      level: 1,
      name: "多 Agent 对比",
    });
    expect(heading.id).toBe("cmp-title");
    expect(heading.getAttribute("title")).toBe("多 Agent 对比");

    const iconWrap = container.querySelector(".ui-workspace-header-icon");
    expect(iconWrap?.getAttribute("aria-hidden")).toBe("true");
    expect(iconWrap?.querySelector("svg")).not.toBeNull();

    expect(screen.getByTestId("meta-pill").textContent).toBe("进行中");
    expect(screen.getByTestId("header-subbar").textContent).toBe(
      "对比提示词预览",
    );

    fireEvent.click(screen.getByRole("button", { name: "返回上级" }));
    expect(onBack).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  test("omits optional icon, leading, meta, actions, and subbar containers when not provided", () => {
    const { container } = render(<WorkspaceHeader title="简洁顶栏" />);

    expect(
      screen.getByRole("heading", { level: 1, name: "简洁顶栏" }),
    ).toBeTruthy();
    expect(container.querySelector(".ui-workspace-header-leading")).toBeNull();
    expect(container.querySelector(".ui-workspace-header-icon")).toBeNull();
    expect(container.querySelector(".ui-workspace-header-meta")).toBeNull();
    expect(container.querySelector(".ui-workspace-header-actions")).toBeNull();
    expect(container.querySelector(".ui-workspace-header-subbar")).toBeNull();
  });
});

describe("Unified workspace chrome across all 6 main workspaces (WP-126)", () => {
  beforeEach(async () => {
    stubDomApis();
    localStorage.clear();
    const seed = createSeedState();
    useWorkspacesStore.setState({
      workspaces: structuredClone(seed.workspaces),
      activeWorkspaceId: seed.workspaces[0]?.id ?? null,
    });
    useTasksStore.setState({
      tasks: structuredClone(seed.tasks),
      ready: true,
    });
    useCompareStore.setState({
      comparisons: structuredClone(seed.comparisons),
      ready: true,
    });
    await useSchedulesStore.getState().load();
    useWorkflowsStore.setState({
      workflows: [],
      loading: false,
      ready: true,
    });
    await useProvidersStore.getState().load();
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
    useUiStore.setState({
      view: "newTask",
      selectedTaskId: null,
      selectedComparisonId: null,
      selectedWorkflowId: null,
      selectedScheduleId: null,
      scheduleDialogOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  test("SecondarySidebar renders unified primary action button with data-active and no elevated variant split", () => {
    const onCreate = vi.fn();
    const { container } = render(
      <TooltipProvider>
        <SecondarySidebar
          id="test-sec-sidebar"
          ariaLabel="测试侧栏"
          title="测试工作区"
          primaryAction={{
            label: "新建项目",
            icon: <CalendarClock size={15} aria-hidden="true" />,
            variant: "elevated",
            active: true,
            onClick: onCreate,
          }}
        />
      </TooltipProvider>,
    );

    const createBtn = screen.getByRole("button", { name: "新建项目" });
    expect(createBtn.classList.contains("ui-secondary-sidebar-create")).toBe(
      true,
    );
    expect(
      createBtn.classList.contains("ui-secondary-sidebar-create--elevated"),
    ).toBe(false);
    expect(createBtn.dataset.active).toBe("true");
    expect(
      container.querySelector(".ui-secondary-sidebar-title")?.textContent,
    ).toBe("测试工作区");

    fireEvent.click(createBtn);
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  test("Chat, Compare, Workflows, and Schedules sidebars expose consistent primary create buttons without elevated divergence", () => {
    const { container } = render(
      <TooltipProvider>
        <Sidebar />
        <CompareSidebar />
        <WorkflowSidebar />
        <ScheduleSidebar />
      </TooltipProvider>,
    );

    const chatBtn = within(
      screen.getByRole("complementary", { name: "任务侧栏" }),
    ).getByRole("button", { name: "新聊天" });
    expect(chatBtn.classList.contains("sidebar-new-chat")).toBe(true);
    expect(chatBtn.dataset.active).toBe("true");

    const compareBtn = within(
      screen.getByRole("complementary", { name: "多 Agent 对比侧栏" }),
    ).getByRole("button", { name: "新建对比" });
    expect(compareBtn.classList.contains("ui-secondary-sidebar-create")).toBe(
      true,
    );
    expect(compareBtn.dataset.active).toBe("true");

    const workflowBtn = within(
      screen.getByRole("complementary", { name: "协作流水线侧栏" }),
    ).getByRole("button", { name: "新建协作" });
    expect(workflowBtn.classList.contains("ui-secondary-sidebar-create")).toBe(
      true,
    );
    expect(workflowBtn.dataset.active).toBe("true");

    const scheduleBtn = within(
      screen.getByRole("complementary", { name: "定时任务侧栏" }),
    ).getByRole("button", { name: "新建任务" });
    expect(scheduleBtn.classList.contains("ui-secondary-sidebar-create")).toBe(
      true,
    );

    expect(
      container.querySelector(".ui-secondary-sidebar-create--elevated"),
    ).toBeNull();
  });

  test("Board, Compare, Workflows, Schedules, and Usage workspaces each mount shared WorkspaceHeader with semantic h1", () => {
    const views = [
      { name: "Board", title: "看板", element: <BoardView /> },
      { name: "Compare", title: "多 Agent 对比", element: <CompareLauncher /> },
      {
        name: "Workflows",
        title: "跨 Agent 协作",
        element: <WorkflowLauncher />,
      },
      { name: "Schedules", title: "定时任务", element: <SchedulesView /> },
      {
        name: "Usage",
        title: "用量统计与额度周期",
        element: <UsageDashboardView />,
      },
    ];

    for (const view of views) {
      const { container, unmount } = render(
        <TooltipProvider>{view.element}</TooltipProvider>,
      );
      const header = container.querySelector("header.ui-workspace-header");
      expect(
        header,
        `${view.name} should render WorkspaceHeader`,
      ).not.toBeNull();
      const h1 = within(header as HTMLElement).getByRole("heading", {
        level: 1,
        name: view.title,
      });
      expect(h1).toBeTruthy();
      expect(
        header?.querySelector(".ui-workspace-header-icon svg"),
        `${view.name} WorkspaceHeader should render semantic icon`,
      ).not.toBeNull();
      if (view.name === "Schedules") {
        // Schedules home drops the legacy centered splash hero and promotes + 新建定时任务 to the header.
        expect(container.querySelector(".schedules-hero")).toBeNull();
        expect(
          within(header as HTMLElement).getByRole("button", {
            name: "新建定时任务",
          }),
        ).toBeTruthy();
      }
      unmount();
    }
  });

  test("touched workspace stylesheets use strictly tokens.css variables and share unified header, sidebar, and 840px layout specs", async () => {
    const cssFiles = [
      "./WorkspaceHeader.css",
      "./SecondarySidebar.css",
      "../../styles/shell.css",
      "../../features/board/board.css",
      "../../features/compare/compare.css",
      "../../features/workflows/workflows.css",
      "../../features/schedules/schedules.css",
      "../../features/usage/usage-dashboard.css",
    ] as const;

    const contents: Record<string, string> = {};
    for (const rel of cssFiles) {
      const css = await readLocalText(rel);
      contents[rel] = css;
      expect(css, `${rel} must not hardcode hex colors`).not.toMatch(
        /#[0-9a-fA-F]{3,8}\b/,
      );
      expect(css, `${rel} must not hardcode rgb/rgba colors`).not.toMatch(
        /\brgba?\s*\(/,
      );
    }

    // Shared WorkspaceHeader contract: 44px height, non-scrolling, bottom border, glass-ready.
    const headerCss = contents["./WorkspaceHeader.css"];
    expect(headerCss).toContain("min-height: var(--toolbar-height);");
    expect(headerCss).toContain("border-bottom: 1px solid var(--border);");
    expect(headerCss).toContain("background: var(--bg-panel);");
    expect(headerCss).toContain(
      ':root[data-skin-glass="true"] .ui-workspace-header',
    );

    // Unified sidebar title & 34px primary button across shell.css and SecondarySidebar.css.
    const secondaryCss = contents["./SecondarySidebar.css"];
    const shellCss = contents["../../styles/shell.css"];
    expect(secondaryCss).toContain("font-size: var(--text-lg);");
    expect(secondaryCss).toContain("height: 34px;");
    expect(secondaryCss).toContain("background: var(--bg-subtle);");
    expect(secondaryCss).toContain("border: 1px solid transparent;");
    expect(secondaryCss).not.toContain(
      ".ui-secondary-sidebar-create--elevated",
    );
    expect(shellCss).toContain("background: var(--bg-subtle);");
    expect(shellCss).toContain("border: 1px solid transparent;");

    // Unified 840px width & 20px 24px 36px padding across Compare, Workflows, and Schedules.
    for (const rel of [
      "../../features/compare/compare.css",
      "../../features/workflows/workflows.css",
      "../../features/schedules/schedules.css",
    ] as const) {
      expect(
        contents[rel],
        `${rel} should align to 840px content width`,
      ).toContain("width: min(100%, 840px);");
      expect(contents[rel], `${rel} should align content padding`).toContain(
        "padding: 20px 24px 36px;",
      );
    }
    expect(contents["../../features/schedules/schedules.css"]).not.toContain(
      ".schedules-hero",
    );

    // Usage dashboard locks fixed header with scrollable 1200px body.
    const usageCss = contents["../../features/usage/usage-dashboard.css"];
    expect(usageCss).toMatch(
      /\.usage-dashboard\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*height:\s*100%;[^}]*overflow:\s*hidden;/,
    );
    expect(usageCss).toContain("max-width: 1200px;");
  });
});
