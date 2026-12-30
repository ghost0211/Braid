import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  BarChart3,
  Bot,
  CalendarClock,
  Columns2,
  Gauge,
  Home,
  Inbox,
  LayoutGrid,
  Moon,
  Settings,
  Sun,
  Workflow,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Popover,
  ResizablePanels,
  Skeleton,
  Tabs,
  Tooltip,
  toast,
} from "../components/ui";
import { ApprovalInbox, usePendingInboxCount } from "../features/approvals";
import { isTaskRunning } from "../features/board/task-status";
import { BotReturnBanner } from "../features/bot-shell/BotReturnBanner";
import { openBotWorkspace } from "../features/bot-shell/navigation";
import { connectBotShellSync } from "../features/bot-shell/sync";
import { InfoPanel } from "../features/changes/InfoPanel";
import { Composer, NewTaskView } from "../features/composer";
import { ConversationHeader, ConversationView } from "../features/conversation";
import { ImportSessionsDialog } from "../features/import-sessions/ImportSessionsDialog";
import { PlanPanel } from "../features/plan";
import { ProviderAuthDialog } from "../features/settings/ProviderAuthDialog";
import { SettingsNav } from "../features/settings/SettingsNav";
import { Sidebar } from "../features/sidebar";
import { SkinDynamicBackdrop } from "../features/skins/SkinDynamicBackdrop";
import { SkinIcon } from "../features/skins/SkinIcon";
import "../features/skins/skins.css";
import { UpdaterHost, useUpdaterStore } from "../features/updater";
import { AccountQuotaRing } from "../features/usage/ProviderUsageIndicator";
import { useProviderUsageRefresh } from "../features/usage/useProviderUsageRefresh";
import { t as translate, useT, zhCN } from "../i18n";
import { commandSearchSynonyms } from "../i18n/search-keywords";
import { useApprovalsStore } from "../stores/approvals";
import {
  selectActiveBotCount,
  selectTotalPendingCount,
  useBotsStore,
} from "../stores/bots";
import { useCompareStore } from "../stores/compare";
import {
  clampPanelWidth,
  clampSidebarWidth,
  loadLayoutPrefs,
  saveLayoutPrefs,
} from "../stores/layout-prefs";
import { useQuestionsStore } from "../stores/questions";
import { useSchedulesStore } from "../stores/schedules";
import {
  subscribeSystemTheme,
  systemTheme,
  useSettingsStore,
} from "../stores/settings";
import { bindSkins, useSkinsStore } from "../stores/skins";
import { useTasksStore } from "../stores/tasks";
import {
  isDesktopSidebarVisible,
  isSidebarAutoCollapsedForView,
  type RightTab,
  useSelectedTask,
  useUiStore,
} from "../stores/ui";
import { useWorkflowsStore } from "../stores/workflows";
import { isScratchWorkspace } from "../stores/workspaces";
import { newTask, reportError } from "./actions";
import {
  computeShellPanelMetrics,
  isNarrowViewport,
  isSidebarAutoCollapsedForRightPanel,
} from "./breakpoints";
import { registerBotCommands, registerCommand } from "./commands";
import {
  RIGHT_PANEL_TABS,
  RightPanelTabs,
  SCRATCH_RIGHT_PANEL_TABS,
} from "./RightPanelTabs";
import { bindSelectionScope } from "./selection-scope";
import { Titlebar } from "./Titlebar";
import "./app-shell-polish.css";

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
const PreviewPanel = lazy(() =>
  import("../features/preview/PreviewPanel").then((m) => ({
    default: m.PreviewPanel,
  })),
);
const UsageDashboardView = lazy(() =>
  import("../features/usage/UsageDashboardView").then((m) => ({
    default: m.UsageDashboardView,
  })),
);
const WorkflowSidebar = lazy(() =>
  import("../features/workflows/WorkflowsView").then((m) => ({
    default: m.WorkflowSidebar,
  })),
);
const WorkflowsView = lazy(() =>
  import("../features/workflows/WorkflowsView").then((m) => ({
    default: m.WorkflowsView,
  })),
);
const BotSidebar = lazy(() =>
  import("../features/bot-shell/BotSidebar").then((m) => ({
    default: m.BotSidebar,
  })),
);
const BotWorkspaceHost = lazy(() =>
  import("../features/bot-shell/BotWorkspaceHost").then((m) => ({
    default: m.BotWorkspaceHost,
  })),
);
const BotEditorDialog = lazy(() =>
  import("../features/bots/BotEditorDialog").then((m) => ({
    default: m.BotEditorDialog,
  })),
);

function FeatureLoading() {
  const t = useT();
  return (
    <div
      className="feature-page"
      role="status"
      aria-label={t("common.loading")}
    >
      <Skeleton />
    </div>
  );
}

const rightContent = {
  changes: ChangesPanel,
  artifacts: ArtifactsPanel,
  plan: PlanPanel,
  files: FilesPanel,
  preview: PreviewPanel,
  terminal: TerminalPanel,
  info: InfoPanel,
};
const pageViews = {
  board: BoardView,
  usage: UsageDashboardView,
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
  const t = useT();
  const theme = useSettingsStore((state) => state.settings.theme);
  const lockedPolarity = useSkinsStore((state) => state.lockedPolarity);
  const osTheme = useSyncExternalStore(subscribeSystemTheme, systemTheme);
  const nextTheme =
    (theme === "system" ? osTheme : theme) === "dark" ? "light" : "dark";
  const lockedLabel =
    lockedPolarity === "dark"
      ? t("nav.themeLockedDark")
      : lockedPolarity === "light"
        ? t("nav.themeLockedLight")
        : null;
  const label =
    lockedLabel ??
    (nextTheme === "light"
      ? t("nav.switchLightTheme")
      : t("nav.switchDarkTheme"));
  const Icon =
    lockedPolarity === "dark"
      ? Moon
      : lockedPolarity === "light"
        ? Sun
        : nextTheme === "light"
          ? Sun
          : Moon;

  return (
    <Tooltip
      content={
        lockedLabel
          ? lockedLabel
          : theme === "system"
            ? t("nav.switchThemeSystemSuffix", { label })
            : label
      }
      side="right"
    >
      <button
        type="button"
        className="app-rail-btn"
        aria-label={label}
        aria-disabled={lockedPolarity !== null || undefined}
        data-locked={lockedPolarity !== null ? "true" : undefined}
        onClick={() => {
          if (lockedLabel) {
            toast(lockedLabel);
            return;
          }
          void useSettingsStore
            .getState()
            .setTheme(nextTheme)
            .catch(reportError);
        }}
      >
        <SkinIcon
          slot="navThemeToggle"
          fallbackIcon={Icon}
          size={17}
          strokeWidth={1.75}
        />
      </button>
    </Tooltip>
  );
}

function RailQuotaSlot() {
  return (
    <div className="app-rail-quota-slot">
      <AccountQuotaRing />
      <SkinIcon
        slot="navQuota"
        fallbackIcon={Gauge}
        size={17}
        strokeWidth={1.75}
        className="app-rail-quota-icon"
      />
    </div>
  );
}

function AppIconRail({
  narrow,
  wideAutoCollapsed,
}: {
  narrow: boolean;
  wideAutoCollapsed: boolean;
}) {
  const t = useT();
  const view = useUiStore((state) => state.view);
  const selectedTaskId = useUiStore((state) => state.selectedTaskId);
  const selectedComparisonId = useUiStore(
    (state) => state.selectedComparisonId,
  );
  const approvalInboxAnchor = useUiStore((state) => state.approvalInboxAnchor);
  const setApprovalInboxAnchor = useUiStore(
    (state) => state.setApprovalInboxAnchor,
  );
  const setView = useUiStore((state) => state.setView);
  const openCompare = useUiStore((state) => state.openCompare);
  const openWorkflows = useUiStore((state) => state.openWorkflows);
  const selectedWorkflowId = useUiStore((state) => state.selectedWorkflowId);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const tasks = useTasksStore((state) => state.tasks);
  const comparisons = useCompareStore((state) => state.comparisons);
  const workflows = useWorkflowsStore((state) => state.workflows);
  const activeBotCount = useBotsStore(selectActiveBotCount);
  const botPendingCount = useBotsStore(selectTotalPendingCount);
  const pendingCount = usePendingInboxCount();
  const inboxOpen = useApprovalsStore((state) => state.inboxOpen);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);
  const railInboxOpen = inboxOpen && approvalInboxAnchor === "rail";

  useEffect(() => {
    const disconnectApprovals = useApprovalsStore.getState().connect();
    const disconnectQuestions = useQuestionsStore.getState().connect();
    const unregisterBots = registerBotCommands();
    const unregisterInbox = registerCommand({
      id: "approvals.inbox",
      title: zhCN["command.approvalsInbox"],
      titleKey: "command.approvalsInbox",
      keywords: commandSearchSynonyms.approvalsInbox,
      run: () => {
        useUiStore.getState().setApprovalInboxAnchor("rail");
        useApprovalsStore.getState().setInboxOpen(true);
      },
    });
    const unregisterCompareOpen = registerCommand({
      id: "compare.open",
      title: zhCN["command.compareOpen"],
      titleKey: "command.compareOpen",
      keywords: commandSearchSynonyms.compareOpen,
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
      title: zhCN["command.compareNew"],
      titleKey: "command.compareNew",
      keywords: commandSearchSynonyms.compareNew,
      run: () => useUiStore.getState().openNewCompare(),
    });
    const unregisterUsageOpen = registerCommand({
      id: "usage.open",
      title: zhCN["command.usageOpen"],
      titleKey: "command.usageOpen",
      keywords: commandSearchSynonyms.usageOpen,
      run: () => useUiStore.getState().openUsage(),
    });
    const unregisterWorkflowsOpen = registerCommand({
      id: "workflows.open",
      title: zhCN["command.workflowsOpen"],
      titleKey: "command.workflowsOpen",
      keywords: [
        "workflow",
        "workflows",
        "collab",
        "template",
        "pipeline",
        "review",
      ],
      run: () => {
        const list = useWorkflowsStore.getState().workflows;
        const current = useUiStore.getState().selectedWorkflowId;
        useUiStore.getState().openWorkflows(current ?? list[0]?.id ?? null);
      },
    });
    const unregisterPreviewOpen = registerCommand({
      id: "preview.open",
      title: zhCN["preview.command.open"],
      titleKey: "preview.command.open",
      keywords: commandSearchSynonyms.previewOpen,
      run: () => {
        const ui = useUiStore.getState();
        const { tasks } = useTasksStore.getState();
        const current = ui.selectedTaskId
          ? tasks.find((item) => item.id === ui.selectedTaskId)
          : undefined;
        if (!current) {
          const fallbackTask = tasks.find((item) => !item.archived);
          if (fallbackTask) {
            ui.selectTask(fallbackTask.id);
          } else {
            toast(translate("preview.command.noTask"), "info");
            return;
          }
        } else if (ui.view !== "main") {
          ui.setView("main");
        }
        useUiStore.getState().openRightPanel("preview");
      },
    });
    return () => {
      unregisterPreviewOpen();
      unregisterWorkflowsOpen();
      unregisterUsageOpen();
      unregisterCompareNew();
      unregisterCompareOpen();
      unregisterInbox();
      unregisterBots();
      disconnectQuestions();
      disconnectApprovals();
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
  const workflowsHasRunning = workflows.some((wf) =>
    wf.stages.some((st) => st.status === "running"),
  );
  const isChatView = view === "main" || view === "newTask";

  return (
    <nav className="app-rail" aria-label={t("nav.main")}>
      <div className="app-rail-group">
        <Tooltip content={t("nav.chat")} side="right">
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.chat")}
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
            <SkinIcon
              slot="navNewChat"
              fallbackIcon={Home}
              size={17}
              strokeWidth={isChatView ? 2.1 : undefined}
            />
          </button>
        </Tooltip>

        <Tooltip
          content={
            botPendingCount > 0
              ? t("nav.botsPending", { count: botPendingCount })
              : activeBotCount > 0
                ? t("nav.botsRunning", { count: activeBotCount })
                : t("nav.bots")
          }
          side="right"
        >
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.bots")}
            aria-current={view === "bots" ? "page" : undefined}
            data-active={view === "bots" || undefined}
            data-running-count={activeBotCount || undefined}
            data-pending-count={botPendingCount || undefined}
            onClick={() => {
              if (view !== "bots") {
                openBotWorkspace();
              } else if (narrow) {
                toggleSidebar();
              }
            }}
          >
            <Bot
              size={17}
              strokeWidth={view === "bots" ? 2.1 : 1.75}
              aria-hidden="true"
            />
            {botPendingCount > 0 ? (
              <span
                className="app-rail-dot app-rail-dot--approval"
                aria-hidden="true"
              />
            ) : activeBotCount > 0 ? (
              <span
                className="app-rail-dot app-rail-dot--running"
                aria-hidden="true"
              />
            ) : null}
          </button>
        </Tooltip>

        <Tooltip
          content={
            runningCount > 0
              ? t("nav.boardRunning", { count: runningCount })
              : t("nav.board")
          }
          side="right"
        >
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.board")}
            aria-current={view === "board" ? "page" : undefined}
            data-active={view === "board" || undefined}
            onClick={() => setView("board")}
          >
            <SkinIcon
              slot="navBoard"
              fallbackIcon={LayoutGrid}
              size={17}
              strokeWidth={view === "board" ? 2.1 : undefined}
            />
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
              ? t("nav.compareApproval")
              : compareHasRunning
                ? t("nav.compareRunning")
                : t("nav.compareFull")
          }
          side="right"
        >
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.compare")}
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
              } else if (narrow || wideAutoCollapsed) {
                toggleSidebar();
              }
            }}
          >
            <SkinIcon
              slot="navCompare"
              fallbackIcon={Columns2}
              size={17}
              strokeWidth={view === "compare" ? 2.1 : undefined}
            />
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

        <Tooltip
          content={
            workflowsHasRunning ? t("nav.workflowsRunning") : t("nav.workflows")
          }
          side="right"
        >
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.workflows")}
            aria-current={view === "workflows" ? "page" : undefined}
            data-active={view === "workflows" || undefined}
            onClick={() => {
              if (view !== "workflows") {
                const defaultId =
                  selectedWorkflowId ?? workflows[0]?.id ?? null;
                openWorkflows(defaultId);
              } else if (narrow) {
                toggleSidebar();
              }
            }}
          >
            <SkinIcon
              slot="navWorkflows"
              fallbackIcon={Workflow}
              size={17}
              strokeWidth={view === "workflows" ? 2.1 : undefined}
            />
            {workflowsHasRunning && (
              <span
                className="app-rail-dot app-rail-dot--running"
                aria-hidden="true"
              />
            )}
          </button>
        </Tooltip>

        <Tooltip content={t("nav.schedules")} side="right">
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.schedules")}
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
            <SkinIcon
              slot="navSchedules"
              fallbackIcon={CalendarClock}
              size={17}
              strokeWidth={view === "schedules" ? 2.1 : undefined}
            />
          </button>
        </Tooltip>

        <Tooltip content={t("nav.usage")} side="right">
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.usage")}
            aria-current={view === "usage" ? "page" : undefined}
            data-active={view === "usage" || undefined}
            onClick={() => setView("usage")}
          >
            <SkinIcon
              slot="navUsage"
              fallbackIcon={BarChart3}
              size={17}
              strokeWidth={view === "usage" ? 2.1 : undefined}
            />
          </button>
        </Tooltip>

        <Popover.Root
          open={railInboxOpen}
          onOpenChange={(open) => {
            if (open) setApprovalInboxAnchor("rail");
            setInboxOpen(open);
          }}
        >
          <Tooltip
            content={
              pendingCount > 0
                ? t("nav.approvalsCount", { count: pendingCount })
                : t("nav.approvals")
            }
            side="right"
          >
            <Popover.Trigger asChild>
              <button
                type="button"
                className="app-rail-btn"
                aria-label={
                  pendingCount > 0
                    ? t("nav.approvalsCountAria", { count: pendingCount })
                    : t("nav.approvals")
                }
                data-count={pendingCount}
                data-active={railInboxOpen || undefined}
              >
                <SkinIcon
                  slot="navApprovals"
                  fallbackIcon={Inbox}
                  size={17}
                  strokeWidth={railInboxOpen ? 2.1 : undefined}
                />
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
            data-inbox-anchor="rail"
            className="approval-inbox-popover"
            onOpenAutoFocus={(event) => event.preventDefault()}
          >
            <ApprovalInbox onClose={() => setInboxOpen(false)} />
          </Popover.Content>
        </Popover.Root>

        <Tooltip content={t("nav.settings")} side="right">
          <button
            type="button"
            className="app-rail-btn"
            aria-label={t("nav.settings")}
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
            <SkinIcon
              slot="navSettings"
              fallbackIcon={Settings}
              size={17}
              strokeWidth={view === "settings" ? 2.1 : undefined}
            />
          </button>
        </Tooltip>
      </div>
      <div className="app-rail-footer">
        <RailThemeToggle />
        <RailQuotaSlot />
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
  const t = useT();
  const task = useSelectedTask();
  const ready = useTasksStore((state) => state.ready);
  if (!ready)
    return (
      <div
        className="shell-loading"
        role="status"
        aria-label={t("shell.loadingTask")}
      >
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
      <BotReturnBanner />
      <div className="conversation-content">
        <ConversationView />
      </div>
      <div className="conversation-composer" data-braid-composer>
        <Composer />
      </div>
    </>
  );
}

function RightPanel({ isScratch }: { isScratch: boolean }) {
  const t = useT();
  const { rightTab, openRightPanel, toggleRightPanel } = useUiStore();
  const tabs = isScratch ? SCRATCH_RIGHT_PANEL_TABS : RIGHT_PANEL_TABS;
  const activeTab: RightTab =
    isScratch && rightTab === "changes" ? "artifacts" : rightTab;
  return (
    <aside
      id="braid-right-panel"
      className="right-panel"
      aria-label={t("shell.rightPanel")}
    >
      <Tabs.Root
        value={activeTab}
        onValueChange={(tab) => openRightPanel(tab as RightTab)}
        className="right-tabs"
      >
        <RightPanelTabs
          tabs={tabs}
          activeTab={activeTab}
          onSelectTab={(tab) => openRightPanel(tab)}
          onClosePanel={toggleRightPanel}
        />
        {tabs.map((tab) => {
          const Content = rightContent[tab];
          return (
            <Tabs.Content
              className="right-tab-content"
              data-selection-zone="right-panel"
              key={tab}
              value={tab}
            >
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
  const t = useT();
  useProviderUsageRefresh();
  const scheduleDialogOpen = useUiStore((state) => state.scheduleDialogOpen);
  const botEditorDialogOpen = useUiStore((state) => state.botEditorDialogOpen);
  const botEditorInitialTemplate = useUiStore(
    (state) => state.botEditorInitialTemplate,
  );
  const closeCreateBotDialog = useUiStore(
    (state) => state.closeCreateBotDialog,
  );

  useEffect(() => {
    const store = useSchedulesStore.getState();
    const disconnect = store.connect();
    const disconnectSkins = bindSkins();
    const unbindSelection = bindSelectionScope();
    const disconnectBots = connectBotShellSync();
    void store.load().catch(() => undefined);
    void useCompareStore
      .getState()
      .load()
      .catch(() => undefined);
    void useWorkflowsStore
      .getState()
      .load()
      .catch(() => undefined);
    return () => {
      disconnectBots();
      unbindSelection();
      disconnectSkins();
      disconnect();
    };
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
  const narrow = isNarrowViewport(width);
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
    wideViewSidebarExpanded,
    rightPanelOpen,
    toggleRightPanel,
    toggleSidebar,
  } = useUiStore();
  const isSettings = view === "settings";
  const isBots = view === "bots";
  const isSchedules = view === "schedules";
  const isCompare = view === "compare";
  const isWorkflows = view === "workflows";
  const task = useSelectedTask();
  const isScratch = task ? isScratchWorkspace(task.workspaceId) : false;
  const showRight = view === "main" && Boolean(task) && rightPanelOpen;
  const rightPanelAutoCollapsed = isSidebarAutoCollapsedForRightPanel(
    showRight,
    width,
  );
  const wideAutoCollapsed =
    (isSidebarAutoCollapsedForView(view, width) && !wideViewSidebarExpanded) ||
    rightPanelAutoCollapsed;
  const showDesktopSidebar =
    !rightPanelAutoCollapsed &&
    isDesktopSidebarVisible(
      { view, sidebarCollapsed, wideViewSidebarExpanded },
      width,
    );
  const showMobileSidebar =
    (narrow || rightPanelAutoCollapsed) && sidebarMobileOpen;
  const { drawer, sidebar, maxSidebar, panel, minPanel, maxPanel } =
    computeShellPanelMetrics({
      viewportWidth: width,
      showDesktopSidebar,
      showRight,
      sidebarWidth,
      panelWidth,
    });
  const Page =
    view === "main" ||
    view === "newTask" ||
    view === "bots" ||
    view === "settings" ||
    view === "compare" ||
    view === "workflows" ||
    view === "schedules"
      ? null
      : pageViews[view];

  return (
    <div className="app-shell">
      <SkinDynamicBackdrop />
      <Titlebar />
      <div
        className="shell-body"
        data-narrow={narrow}
        data-mobile-sidebar={showMobileSidebar}
        data-sidebar-open={showDesktopSidebar}
        data-wide-auto-collapsed={wideAutoCollapsed || undefined}
        data-drawer={drawer}
      >
        <AppIconRail narrow={narrow} wideAutoCollapsed={wideAutoCollapsed} />
        {showDesktopSidebar && (
          <div className="sidebar-frame" style={{ width: sidebar }}>
            {isSettings ? (
              <SettingsNav />
            ) : isBots ? (
              <Suspense fallback={<FeatureLoading />}>
                <BotSidebar />
              </Suspense>
            ) : isCompare ? (
              <Suspense fallback={<FeatureLoading />}>
                <CompareSidebar />
              </Suspense>
            ) : isWorkflows ? (
              <Suspense fallback={<FeatureLoading />}>
                <WorkflowSidebar />
              </Suspense>
            ) : isSchedules ? (
              <Suspense fallback={<FeatureLoading />}>
                <ScheduleSidebar />
              </Suspense>
            ) : (
              <Sidebar />
            )}
            <ResizablePanels
              label={t("shell.resizeSidebar")}
              controls={
                isSettings
                  ? "braid-settings-nav"
                  : isBots
                    ? "braid-bots-sidebar"
                    : isCompare
                      ? "braid-compare-sidebar"
                      : isWorkflows
                        ? "braid-workflow-sidebar"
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
                  ? t("shell.collapseSettingsSidebar")
                  : isBots
                    ? t("shell.collapseBotsSidebar")
                    : isCompare
                      ? t("shell.collapseCompareSidebar")
                      : isWorkflows
                        ? t("shell.collapseWorkflowsSidebar")
                        : isSchedules
                          ? t("shell.collapseSchedulesSidebar")
                          : t("shell.collapseTaskSidebar")
              }
              onClick={toggleSidebar}
            />
            <div
              className="sidebar-frame sidebar-frame--mobile"
              style={{ width: 236 }}
            >
              {isSettings ? (
                <SettingsNav />
              ) : isBots ? (
                <Suspense fallback={<FeatureLoading />}>
                  <BotSidebar />
                </Suspense>
              ) : isCompare ? (
                <Suspense fallback={<FeatureLoading />}>
                  <CompareSidebar />
                </Suspense>
              ) : isWorkflows ? (
                <Suspense fallback={<FeatureLoading />}>
                  <WorkflowSidebar />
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
              ) : view === "bots" ? (
                <div className="feature-page feature-page--bots">
                  <BotWorkspaceHost />
                </div>
              ) : view === "settings" ? (
                <div className="feature-page feature-page--settings">
                  <SettingsView navHidden={!showDesktopSidebar} />
                </div>
              ) : view === "compare" ? (
                <div className="feature-page feature-page--compare">
                  <CompareView />
                </div>
              ) : view === "workflows" ? (
                <div className="feature-page feature-page--workflows">
                  <WorkflowsView />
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
                  aria-label={t("shell.collapseRightPanel")}
                  onClick={toggleRightPanel}
                />
              )}
              <div className="right-frame" style={{ width: panel }}>
                <ResizablePanels
                  label={t("shell.resizeRightPanel")}
                  controls="braid-right-panel"
                  side="right"
                  value={panel}
                  min={minPanel}
                  max={maxPanel}
                  onResize={handlePanelResize}
                />
                <RightPanel isScratch={isScratch} />
              </div>
            </>
          )}
        </div>
      </div>
      <ImportSessionsDialog />
      <ProviderAuthDialog />
      {scheduleDialogOpen && (
        <Suspense fallback={null}>
          <ScheduleFormDialog />
        </Suspense>
      )}
      {botEditorDialogOpen && (
        <Suspense fallback={null}>
          <BotEditorDialog
            open={botEditorDialogOpen}
            onOpenChange={(open) => {
              if (!open) closeCreateBotDialog();
            }}
            initialTemplate={botEditorInitialTemplate}
            onSaved={(saved) => {
              closeCreateBotDialog();
              openBotWorkspace(saved.id, null, "chat");
            }}
          />
        </Suspense>
      )}
      <UpdaterHost />
    </div>
  );
}
