import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  ChevronDown,
  FolderPlus,
  Minus,
  PanelLeft,
  PanelRight,
  Search,
  Square,
  Triangle,
  X,
} from "lucide-react";
import { Button, DropdownMenu, IconButton, Kbd } from "../components/ui";
import { ApprovalBadge } from "../features/approvals";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { useWorkspacesStore } from "../stores/workspaces";
import { addWorkspace, reportError, selectWorkspace } from "./actions";

function WorkspaceSwitcher() {
  const { activeWorkspaceId, workspaces } = useWorkspacesStore();
  const current = workspaces.find(
    (workspace) => workspace.id === activeWorkspaceId,
  );
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          variant="ghost"
          className="workspace-trigger"
          aria-label="切换工作区"
        >
          <span>{current?.name ?? "工作区"}</span>
          <ChevronDown size={12} />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="start">
        {workspaces.map((workspace) => (
          <DropdownMenu.Item
            className="ui-menu-item"
            key={workspace.id}
            title={workspace.path}
            onSelect={() => selectWorkspace(workspace.id)}
          >
            {workspace.id === activeWorkspaceId ? (
              <Check size={14} />
            ) : (
              <span className="workspace-marker" />
            )}
            {workspace.name}
          </DropdownMenu.Item>
        ))}
        {workspaces.length > 0 && (
          <DropdownMenu.Separator className="ui-menu-separator" />
        )}
        <DropdownMenu.Item
          className="ui-menu-item"
          onSelect={() => {
            void addWorkspace().catch(reportError);
          }}
        >
          <FolderPlus size={14} />
          添加文件夹
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}

function WindowControls() {
  const native = isTauri();
  function act(action: "minimize" | "toggleMaximize" | "close") {
    if (native) void getCurrentWindow()[action]().catch(reportError);
  }
  return (
    <fieldset className="window-controls" aria-label="窗口控制">
      <IconButton
        label="最小化窗口"
        aria-disabled={!native}
        onClick={() => act("minimize")}
      >
        <Minus size={14} />
      </IconButton>
      <IconButton
        label="切换窗口最大化"
        aria-disabled={!native}
        onClick={() => act("toggleMaximize")}
      >
        <Square size={12} />
      </IconButton>
      <IconButton
        label="关闭窗口"
        aria-disabled={!native}
        className="window-close"
        onClick={() => act("close")}
      >
        <X size={14} />
      </IconButton>
    </fieldset>
  );
}

export function Titlebar() {
  const {
    selectedTaskId,
    view,
    setPaletteOpen,
    toggleSidebar,
    toggleRightPanel,
  } = useUiStore();
  const tasks = useTasksStore((state) => state.tasks);
  const demo = useTasksStore((state) => state.demo);
  const running = tasks.filter((task) => task.status === "running").length;
  const pending = tasks.filter(
    (task) => task.status === "awaitingApproval",
  ).length;
  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar-logo" data-tauri-drag-region>
        <span data-tauri-drag-region />
        Braid
      </div>
      <WorkspaceSwitcher />
      <IconButton label="切换任务侧栏" onClick={toggleSidebar}>
        <PanelLeft size={15} />
      </IconButton>
      <Button
        id="braid-palette-trigger"
        className="titlebar-search"
        onClick={() => setPaletteOpen(true)}
      >
        <Search size={14} />
        <span>搜索任务或执行命令</span>
        <Kbd>Ctrl K</Kbd>
      </Button>
      <div className="titlebar-status">
        <span className="titlebar-pill" title={`${running} 运行中`}>
          <span className="running-dot" />
          {running}
          <span className="titlebar-status-label">运行中</span>
        </span>
        {demo ? (
          <span
            className="titlebar-pill titlebar-pill-approval"
            title={`${pending} 待审批`}
          >
            <Triangle size={10} />
            {pending}
            <span className="titlebar-status-label">待审批</span>
          </span>
        ) : null}
        <div className="titlebar-approval-slot">
          <ApprovalBadge />
        </div>
      </div>
      {view === "main" && selectedTaskId && (
        <IconButton label="切换右面板" onClick={toggleRightPanel}>
          <PanelRight size={15} />
        </IconButton>
      )}
      <WindowControls />
    </header>
  );
}
