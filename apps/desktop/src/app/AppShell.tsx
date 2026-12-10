import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  CalendarClock,
  Columns2,
  Home,
  Inbox,
  LayoutGrid,
  Moon,
  Settings,
  Sun,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  IconButton,
  Popover,
  ResizablePanels,
  Skeleton,
  Tabs,
  Tooltip,
} from "../components/ui";
import { ApprovalInbox } from "../features/approvals";
import { isTaskRunning } from "../features/board/task-status";
import { InfoPanel } from "../features/changes/InfoPanel";
import { Composer, NewTaskView } from "../features/composer";
import { ConversationHeader, ConversationView } from "../features/conversation";
import { ImportSessionsDialog } from "../features/import-sessions/ImportSessionsDialog";
import { PlanPanel } from "../features/plan";
import { SettingsNav } from "../features/settings/SettingsNav";
import { Sidebar } from "../features/sidebar";
import { UpdaterHost, useUpdaterStore } from "../features/updater";
import { AccountQuotaRing } from "../features/usage/ProviderUsageIndicator";
import { useProviderUsageRefresh } from "../features/usage/useProviderUsageRefresh";
import { useApprovalsStore } from "../stores/approvals";
import { useCompareStore } from "../stores/compare";
import {
  clampPanelWidth,
  clampSidebarWidth,
  loadLayoutPrefs,
  saveLayoutPrefs,
} from "../stores/layout-prefs";
import { useSchedulesStore } from "../stores/schedules";
import {
  subscribeSystemTheme,
  systemTheme,
  useSettingsStore,
} from "../stores/settings";
import { useTasksStore } from "../stores/tasks";
import { type RightTab, useSelectedTask, useUiStore } from "../stores/ui";
import { isScratchWorkspace } from "../stores/workspaces";
import { newTask, reportError } from "./actions";
import { registerCommand } from "./commands";
import { Titlebar } from "./Titlebar";

const ChangesPanel = lazy(() =>
  import("../features/changes/ChangesPanel").then((m) => ({
    default: m.ChangesPanel,
  })),
);
const FilesPanel = lazy(() =>
  import("../features/changes/FilesPanel").then((m) => ({
    default: m.FilesPanel,
  })),
);
const ScheduleSidebar = lazy(() =>
  import("../features/schedules/ScheduleSidebar").then((m) => ({
    default: m.ScheduleSidebar,
  })),
);
const CompareSidebar = lazy(() =>
  import("../features/compare/CompareSidebar").then((m) => ({
    default: m.CompareSidebar,
  })),
);
const CompareView = lazy(() =>
  import("../features/compare/CompareView").then((m) => ({
    default: m.CompareView,
  })),
);
const ScheduleFormDialog = lazy(() =>
  import("../features/schedules/ScheduleFormDialog").then((m) => ({
    default: m.ScheduleFormDialog,
  })),
);
const ArtifactsPanel = lazy(() =>
  import("../features/artifacts/ArtifactsPanel").then((m) => ({
    default: m.ArtifactsPanel,
  })),
);
const BoardView = lazy(() =>
  import("../features/board/BoardView").then((m) => ({ default: m.BoardView })),
);
const ReviewView = lazy(() =>
  import("../features/changes/ReviewView").then((m) => ({
    default: m.ReviewView,
  })),
);
const OnboardingView = lazy(() =>
  import("../features/onboarding/OnboardingView").then((m) => ({
    default: m.OnboardingView,
  })),
);
const SchedulesView = lazy(() =>
  import("../features/schedules/SchedulesView").then((m) => ({
    default: m.SchedulesView,
  })),
);
const SettingsView = lazy(() =>
  import("../features/settings/SettingsView").then((m) => ({
    default: m.SettingsView,
  })),
);
const TerminalPanel = lazy(() =>
  import("../features/terminal/TerminalPanel").then((m) => ({
    default: m.TerminalPanel,
  })),
);

function FeatureLoading() {
  return (
    <div className="feature-page" role="status" aria-label="正在加载">
      <Skeleton />
    </div>
  );
}

const rightTabs = [
  "changes",
  "artifacts",
  "plan",
  "files",
  "terminal",
  "info",
] as const;
const rightContent = {
  changes: ChangesPanel,
  artifacts: ArtifactsPanel,
  plan: PlanPanel,
  files: FilesPanel,
  terminal: TerminalPanel,
  info: InfoPanel,
};
const pageViews = {
  board: BoardView,
  review: ReviewView,
  onboarding: OnboardingView,
};

function subscribeWidth(notify: () => void) {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
}

function windowWidth() {
  return window.innerWidth;
}

function RailThemeToggle() {
  const theme = useSettingsStore((state) => state.settings.theme);
  const osTheme = useSyncExternalStore(subscribeSystemTheme, systemTheme);
  const nextTheme =
    (theme === "system" ? osTheme : theme) === "dark" ? "light" : "dark";
  const label = nextTheme === "light" ? "切换至浅色主题" : "切换至深色主题";
  const Icon = nextTheme === "light" ? Sun : Moon;

  return (
    <Tooltip
      content={theme === "system" ? `${label}（当前跟随系统）` : label}
      side="right"
    >
      <button
        type="button"
        className="app-rail-btn"
        aria-label={label}
        onClick={() => {
          void useSettingsStore
            .getState()
            .setTheme(nextTheme)
            .catch(reportError);
        }}
      >
        <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

function AppIconRail({ narrow }: { narrow: boolean }) {
  const view = useUiStore((state) => state.view);
  const selectedTaskId = useUiStore((state) => state.selectedTaskId);
  const selectedComparisonId = useUiStore(
    (state) => state.selectedComparisonId,
  );
  const setView = useUiStore((state) => state.setView);
  const openCompare = useUiStore((state) => state.openCompare);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const tasks = useTasksStore((state) => state.tasks);
  const comparisons = useCompareStore((state) => state.comparisons);
  const pendingCount = useApprovalsStore((state) => state.pending.length);
  const inboxOpen = useApprovalsStore((state) => state.inboxOpen);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);

  useEffect(() => {
    const disconnect = useApprovalsStore.getState().connect();
    const unregisterInbox = registerCommand({
      id: "approvals.inbox",
      title: "打开审批收件箱",
      keywords: ["approval", "inbox", "permission", "审批"],
      run: () => useApprovalsStore.getState().setInboxOpen(true),
    });
    const unregisterCompareOpen = registerCommand({
      id: "compare.open",
      title: "打开多 Agent 对比",
      keywords: ["compare", "arena", "diff", "side by side", "对比", "竞技场"],
      run: () => {
        const list = useCompareStore.getState().comparisons;
        const current = useUiStore.getState().selectedComparisonId;
        const fallback =
          current ??
          list.find((item) => item.status === "active")?.id ??
          list[0]?.id ??
          null;
        useUiStore.getState().openCompare(fallback);
      },
    });
    const unregisterCompareNew = registerCommand({
      id: "compare.new",
      title: "新建多 Agent 对比",
      keywords: ["compare", "new", "arena", "新建对比", "多 agent"],
      run: () => useUiStore.getState().openNewCompare(),
    });
    return () => {
      unregisterCompareNew();
      unregisterCompareOpen();
      unregisterInbox();
      disconnect();
    };
  }, []);

  const runningCount = tasks.filter(
    (task) => !task.archived && isTaskRunning(task.status),
  ).length;
  const tasksById = new Map(tasks.map((task) => [task.id, task]));
  const activeCompareTasks = comparisons
    .filter((item) => item.status === "active")
    .flatMap((item) =>
      item.entries
        .map((entry) => tasksById.get(entry.taskId))
        .filter((task): task is NonNullable<typeof task> => Boolean(task)),
    );
  const compareHasApproval = activeCompareTasks.some(
    (task) => task.status === "awaitingApproval",
  );
  const compareHasRunning = activeCompareTasks.some(
    (task) => task.status === "running" || task.status === "starting",
  );
  const isChatView = view === "main" || view === "newTask";

  return (
    <nav className="app-rail" aria-label="主导航">
      <div className="app-rail-group">
        <Tooltip content="聊天" side="right">
          <button
            type="button"
            className="app-rail-btn"
            aria-label="聊天"
            aria-current={isChatView ? "page" : undefined}
            data-active={isChatView || undefined}
            onClick={() => {
              if (!isChatView) {
                setView(selectedTaskId ? "main" : "newTask");
              } else if (narrow) {
                toggleSidebar();
              }
            }}
          >
            <Home size={17} strokeWidth={isChatView ? 2.1 : 1.75} />
          </button>
        </Tooltip>

        <Tooltip
          content={runningCount > 0 ? `看板 · ${runningCount} 运行中` : "看板"}
          side="right"
        >
          <button
            type="button"
            className="app-rail-btn"
            aria-label="看板"
            aria-current={view === "board" ? "page" : undefined}
            data-active={view === "board" || undefined}
            onClick={() => setView("board")}
          >
            <LayoutGrid size={17} strokeWidth={view === "board" ? 2.1 : 1.75} />
            {runningCount > 0 && (
              <span
                className="app-rail-dot app-rail-dot--running"
                aria-hidden="true"
              />
            )}
          </button>
        </Tooltip>

        <Tooltip
          content={
            compareHasApproval
              ? "对比 · 有待审批候选"
              : compareHasRunning
                ? "对比 · 候选中运行"
                : "多 Agent 对比"
          }
          side="right"
        >
          <button
            type="button"
            className="app-rail-btn"
            aria-label="对比"
            aria-current={view === "compare" ? "page" : undefined}
            data-active={view === "compare" || undefined}
            onClick={() => {
              if (view !== "compare") {
                const defaultId =
                  selectedComparisonId ??
                  comparisons.find((item) => item.status === "active")?.id ??
                  comparisons[0]?.id ??
                  null;
                openCompare(defaultId);
              } else if (narrow) {
                toggleSidebar();
              }
            }}
          >
            <Columns2 size={17} strokeWidth={view === "compare" ? 2.1 : 1.75} />
            {compareHasApproval ? (
              <span
                className="app-rail-dot app-rail-dot--approval"
                aria-hidden="true"
              />
            ) : compareHasRunning ? (
              <span
                className="app-rail-dot app-rail-dot--running"
                aria-hidden="true"
              />
            ) : null}
          </button>
        </Tooltip>

        <Tooltip content="定时任务" side="right">
          <button
            type="button"
            className="app-rail-btn"
            aria-label="定时任务"
            aria-current={view === "schedules" ? "page" : undefined}
            data-active={view === "schedules" || undefined}
            onClick={() => {
              if (view !== "schedules") {
                setView("schedules");
              } else if (narrow) {
                toggleSidebar();
              }
            }}
          >
            <CalendarClock
              size={17}
              strokeWidth={view === "schedules" ? 2.1 : 1.75}
            />
          </button>
        </Tooltip>

        <Popover.Root open={inboxOpen} onOpenChange={setInboxOpen}>
          <Tooltip
            content={
              pendingCount > 0
                ? `审批收件箱 · ${pendingCount} 待审批`
                : "审批收件箱"
            }
            side="right"
          >
            <Popover.Trigger asChild>
              <button
                type="button"
                className="app-rail-btn"
                aria-label={
                  pendingCount > 0
                    ? `审批收件箱（${pendingCount} 条待审批）`
                    : "审批收件箱"
                }
                data-active={inboxOpen || undefined}
              >
                <Inbox size={17} strokeWidth={inboxOpen ? 2.1 : 1.75} />
                {pendingCount > 0 && (
                  <span
                    className="app-rail-dot app-rail-dot--approval"
                    aria-hidden="true"
                  />
                )}
              </button>
            </Popover.Trigger>
          </Tooltip>
          <Popover.Content
            side="right"
            align="start"
            sideOffset={8}
            className="approval-inbox-popover"
            onOpenAutoFocus={(event) => event.preventDefault()}
          >
            <ApprovalInbox onClose={() => setInboxOpen(false)} />
          </Popover.Content>
        </Popover.Root>

        <Tooltip content="设置" side="right">
          <button
            type="button"
            className="app-rail-btn"
            aria-label="设置"
            aria-current={view === "settings" ? "page" : undefined}
            data-active={view === "settings" || undefined}
            onClick={() => {
              if (view !== "settings") {
                setView("settings");
              } else if (narrow) {
                toggleSidebar();
              }
            }}
          >
            <Settings
              size={17}
              strokeWidth={view === "settings" ? 2.1 : 1.75}
            />
          </button>
        </Tooltip>
      </div>
      <div className="app-rail-footer">
        <RailThemeToggle />
        <AccountQuotaRing />
      </div>
    </nav>
  );
}

function NewTaskPage() {
  return (
    <div className="feature-page" data-braid-composer>
      <NewTaskView />
    </div>
  );
}

function Conversation() {
  const task = useSelectedTask();
  const ready = useTasksStore((state) => state.ready);
  if (!ready)
    return (
      <div className="shell-loading" role="status" aria-label="加载任务">
        <Skeleton />
        <Skeleton />
        <Skeleton />
      </div>
    );
  if (!task) return <NewTaskPage />;
  return (
    <>
      <div className="conversation-header">
        <ConversationHeader />
      </div>
      <div className="conversation-content">
        <ConversationView />
      </div>
      <div className="conversation-composer" data-braid-composer>
        <Composer />
      </div>
    </>
  );
}

function RightPanel() {
  const { rightTab, openRightPanel, toggleRightPanel } = useUiStore();
  return (
    <aside id="braid-right-panel" className="right-panel" aria-label="任务详情">
      <Tabs.Root
        value={rightTab}
        onValueChange={(tab) => openRightPanel(tab as RightTab)}
        className="right-tabs"
      >
        <div className="right-toolbar">
          <Tabs.List aria-label="任务详情选项卡">
            {rightTabs.map((tab) => (
              <Tabs.Trigger key={tab} value={tab}>
                {tab[0].toUpperCase()}
                {tab.slice(1)}
              </Tabs.Trigger>
            ))}
          </Tabs.List>
          <IconButton label="关闭右面板" onClick={toggleRightPanel}>
            <X size={14} />
          </IconButton>
        </div>
        {rightTabs.map((tab) => {
          const Content = rightContent[tab];
          return (
            <Tabs.Content className="right-tab-content" key={tab} value={tab}>
              <Suspense fallback={<FeatureLoading />}>
                <Content />
              </Suspense>
            </Tabs.Content>
          );
        })}
      </Tabs.Root>
    </aside>
  );
}

export function AppShell({ ipc }: { ipc: "tauri" | "mock" }) {
  useProviderUsageRefresh();
  const scheduleDialogOpen = useUiStore((state) => state.scheduleDialogOpen);

  useEffect(() => {
    const store = useSchedulesStore.getState();
    const disconnect = store.connect();
    void store.load().catch(() => undefined);
    void useCompareStore
      .getState()
      .load()
      .catch(() => undefined);
    return disconnect;
  }, []);

  useEffect(() => {
    if (ipc !== "tauri" || !isTauri()) return;
    let active = true;
    const subscription = listen<string>(
      "braid://tray-action",
      ({ payload }) => {
        if (!active) return;
        if (payload === "newTask") newTask();
        if (payload === "checkUpdates") {
          void useUpdaterStore.getState().checkForUpdates({ openDialog: true });
        }
      },
    );
    void subscription.catch((error) => {
      if (active) reportError(error);
    });
    return () => {
      active = false;
      void subscription
        .then(
          (unlisten) => unlisten(),
          () => undefined,
        )
        .catch(reportError);
    };
  }, [ipc]);

  const width = useSyncExternalStore(subscribeWidth, windowWidth);
  const narrow = width < 860;
  const drawer = width < 1200;
  const [sidebarWidth, setSidebarWidth] = useState(
    () => loadLayoutPrefs().sidebarWidth,
  );
  const [panelWidth, setPanelWidth] = useState(
    () => loadLayoutPrefs().panelWidth,
  );
  const handleSidebarResize = (next: number) => {
    const clamped = clampSidebarWidth(next);
    setSidebarWidth(clamped);
    saveLayoutPrefs({ sidebarWidth: clamped });
  };
  const handlePanelResize = (next: number) => {
    const clamped = clampPanelWidth(next);
    setPanelWidth(clamped);
    saveLayoutPrefs({ panelWidth: clamped });
  };
  const {
    view,
    sidebarCollapsed,
    sidebarMobileOpen,
    rightPanelOpen,
    toggleRightPanel,
    toggleSidebar,
  } = useUiStore();
  const isSettings = view === "settings";
  const isSchedules = view === "schedules";
  const isCompare = view === "compare";
  const task = useSelectedTask();
  const isScratch = task ? isScratchWorkspace(task.workspaceId) : false;
  const showRight =
    view === "main" && Boolean(task) && !isScratch && rightPanelOpen;
  const showDesktopSidebar = !narrow && !sidebarCollapsed;
  const showMobileSidebar = narrow && sidebarMobileOpen;
  const maxSidebar = Math.max(
    190,
    Math.min(360, width - 48 - 420 - (showRight && !drawer ? 336 : 16)),
  );
  const sidebar = Math.min(sidebarWidth, maxSidebar);
  const maxPanel = Math.max(
    320,
    Math.min(
      Math.floor(width / 2),
      drawer
        ? width - 64
        : width - 48 - (showDesktopSidebar ? sidebar : 0) - 436,
    ),
  );
  const panel = Math.min(panelWidth, maxPanel);
  const Page =
    view === "main" ||
    view === "newTask" ||
    view === "settings" ||
    view === "compare" ||
    view === "schedules"
      ? null
      : pageViews[view];

  return (
    <div className="app-shell">
      <Titlebar />
      <div
        className="shell-body"
        data-narrow={narrow}
        data-mobile-sidebar={showMobileSidebar}
        data-sidebar-open={showDesktopSidebar}
        data-drawer={drawer}
      >
        <AppIconRail narrow={narrow} />
        {showDesktopSidebar && (
          <div className="sidebar-frame" style={{ width: sidebar }}>
            {isSettings ? (
              <SettingsNav />
            ) : isCompare ? (
              <Suspense fallback={<FeatureLoading />}>
                <CompareSidebar />
              </Suspense>
            ) : isSchedules ? (
              <Suspense fallback={<FeatureLoading />}>
                <ScheduleSidebar />
              </Suspense>
            ) : (
              <Sidebar />
            )}
            <ResizablePanels
              label="调整侧栏宽度"
              controls={
                isSettings
                  ? "braid-settings-nav"
                  : isCompare
                    ? "braid-compare-sidebar"
                    : isSchedules
                      ? "braid-schedule-sidebar"
                      : "braid-sidebar"
              }
              side="left"
              value={sidebar}
              min={190}
              max={maxSidebar}
              onResize={handleSidebarResize}
            />
          </div>
        )}
        {showMobileSidebar && (
          <>
            <button
              type="button"
              className="shell-backdrop sidebar-backdrop"
              aria-label={
                isSettings
                  ? "收起设置侧栏"
                  : isCompare
                    ? "收起对比侧栏"
                    : isSchedules
                      ? "收起定时任务侧栏"
                      : "收起任务侧栏"
              }
              onClick={toggleSidebar}
            />
            <div
              className="sidebar-frame sidebar-frame--mobile"
              style={{ width: 236 }}
            >
              {isSettings ? (
                <SettingsNav />
              ) : isCompare ? (
                <Suspense fallback={<FeatureLoading />}>
                  <CompareSidebar />
                </Suspense>
              ) : isSchedules ? (
                <Suspense fallback={<FeatureLoading />}>
                  <ScheduleSidebar />
                </Suspense>
              ) : (
                <Sidebar />
              )}
            </div>
          </>
        )}
        <div className="shell-workspace" data-right-open={showRight && !drawer}>
          <main className="shell-main" data-ipc={ipc} data-view={view}>
            <Suspense fallback={<FeatureLoading />}>
              {view === "main" ? (
                <Conversation />
              ) : view === "newTask" ? (
                <NewTaskPage />
              ) : view === "settings" ? (
                <div className="feature-page feature-page--settings">
                  <SettingsView navHidden={!showDesktopSidebar} />
                </div>
              ) : view === "compare" ? (
                <div className="feature-page feature-page--compare">
                  <CompareView />
                </div>
              ) : view === "schedules" ? (
                <div className="feature-page feature-page--schedules">
                  <SchedulesView />
                </div>
              ) : (
                Page && (
                  <div className="feature-page">
                    <Page />
                  </div>
                )
              )}
            </Suspense>
          </main>
          {showRight && (
            <>
              {drawer && (
                <button
                  type="button"
                  className="shell-backdrop right-backdrop"
                  aria-label="收起任务详情"
                  onClick={toggleRightPanel}
                />
              )}
              <div className="right-frame" style={{ width: panel }}>
                <ResizablePanels
                  label="调整右面板宽度"
                  controls="braid-right-panel"
                  side="right"
                  value={panel}
                  min={320}
                  max={maxPanel}
                  onResize={handlePanelResize}
                />
                <RightPanel />
              </div>
            </>
          )}
        </div>
      </div>
      <ImportSessionsDialog />
      {scheduleDialogOpen && (
        <Suspense fallback={null}>
          <ScheduleFormDialog />
        </Suspense>
      )}
      <UpdaterHost />
    </div>
  );
}
