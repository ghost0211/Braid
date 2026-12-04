import { X } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import {
  Button,
  EmptyState,
  IconButton,
  ResizablePanels,
  Skeleton,
  Tabs,
} from "../components/ui";
import { BoardView } from "../features/board";
import {
  ChangesPanel,
  FilesPanel,
  InfoPanel,
  ReviewView,
} from "../features/changes";
import { Composer, NewTaskView } from "../features/composer";
import { ConversationHeader, ConversationView } from "../features/conversation";
import { OnboardingView } from "../features/onboarding";
import { PlanPanel } from "../features/plan";
import { SettingsView } from "../features/settings";
import { Sidebar } from "../features/sidebar";
import { useTasksStore } from "../stores/tasks";
import { type RightTab, useSelectedTask, useUiStore } from "../stores/ui";
import { useWorkspacesStore } from "../stores/workspaces";
import { addWorkspace, reportError } from "./actions";
import { DemoChanges, DemoConversation } from "./DemoPanels";
import { Titlebar } from "./Titlebar";

const rightTabs = ["changes", "plan", "files", "info"] as const;
const rightContent = {
  changes: ChangesPanel,
  plan: PlanPanel,
  files: FilesPanel,
  info: InfoPanel,
};
const pageViews = {
  board: BoardView,
  review: ReviewView,
  settings: SettingsView,
  onboarding: OnboardingView,
};

function subscribeWidth(notify: () => void) {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
}

function windowWidth() {
  return window.innerWidth;
}

function NewTaskPage() {
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  if (!workspaces.length)
    return (
      <EmptyState title="添加工作区">
        <Button
          variant="primary"
          onClick={() => {
            void addWorkspace().catch(reportError);
          }}
        >
          添加文件夹
        </Button>
      </EmptyState>
    );
  return (
    <div className="feature-page" data-braid-composer>
      <NewTaskView />
    </div>
  );
}

function Conversation() {
  const task = useSelectedTask();
  const { ready, demo } = useTasksStore();
  if (!ready)
    return (
      <div className="shell-loading" role="status" aria-label="加载任务">
        <Skeleton />
        <Skeleton />
        <Skeleton />
      </div>
    );
  if (!task) return <NewTaskPage />;
  if (demo && task.id.startsWith("demo-"))
    return <DemoConversation key={task.id} task={task} />;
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
  const task = useSelectedTask();
  const demo = useTasksStore((state) => state.demo);
  const value = rightTab === "terminal" ? "changes" : rightTab;
  return (
    <aside id="braid-right-panel" className="right-panel" aria-label="任务详情">
      <Tabs.Root
        value={value}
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
              {tab === "changes" && demo && task?.id.startsWith("demo-") ? (
                <DemoChanges task={task} />
              ) : (
                <Content />
              )}
            </Tabs.Content>
          );
        })}
      </Tabs.Root>
    </aside>
  );
}

export function AppShell({ ipc }: { ipc: "tauri" | "mock" }) {
  const width = useSyncExternalStore(subscribeWidth, windowWidth);
  const narrow = width < 860;
  const drawer = width < 1200;
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [panelWidth, setPanelWidth] = useState(400);
  const {
    view,
    sidebarCollapsed,
    sidebarMobileOpen,
    rightPanelOpen,
    toggleRightPanel,
    toggleSidebar,
  } = useUiStore();
  const task = useSelectedTask();
  const showRight = view === "main" && Boolean(task) && rightPanelOpen;
  const rail = narrow || sidebarCollapsed;
  const mobileSidebar = narrow && sidebarMobileOpen;
  const maxSidebar = Math.min(
    400,
    width - 480 - (showRight && !drawer ? 320 : 0),
  );
  const sidebar = Math.min(sidebarWidth, maxSidebar);
  const maxPanel = Math.min(
    Math.floor(width / 2),
    drawer ? width : width - 480 - (rail ? 48 : sidebar),
  );
  const panel = Math.min(panelWidth, maxPanel);
  const Page = view === "main" || view === "newTask" ? null : pageViews[view];
  return (
    <div className="app-shell">
      <Titlebar />
      <div
        className="shell-body"
        data-rail={rail}
        data-mobile-sidebar={mobileSidebar}
        data-drawer={drawer}
      >
        <div className="sidebar-frame" style={{ width: rail ? 48 : sidebar }}>
          <Sidebar />
          {mobileSidebar && (
            <button
              type="button"
              className="shell-backdrop sidebar-backdrop"
              aria-label="收起任务侧栏"
              onClick={toggleSidebar}
            />
          )}
          {!rail && (
            <ResizablePanels
              label="调整侧栏宽度"
              controls="braid-sidebar"
              side="left"
              value={sidebar}
              min={200}
              max={maxSidebar}
              onResize={setSidebarWidth}
            />
          )}
        </div>
        <main className="shell-main" data-ipc={ipc} data-view={view}>
          {view === "main" ? (
            <Conversation />
          ) : view === "newTask" ? (
            <NewTaskPage />
          ) : (
            Page && (
              <div className="feature-page">
                <Page />
              </div>
            )
          )}
        </main>
        {showRight && (
          <>
            {drawer && (
              <button
                type="button"
                className="shell-backdrop"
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
                onResize={setPanelWidth}
              />
              <RightPanel />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
