import {
  Bell,
  CalendarClock,
  Check,
  Folder,
  FolderOpen,
  ListFilter,
  Plus,
  Search,
  Server,
  SquarePen,
} from "lucide-react";
import { useState } from "react";
import { addWorkspace, newTask, reportError } from "../../app/actions";
import {
  DropdownMenu,
  IconButton,
  ProviderDot,
  ScrollArea,
  taskStatusLabels,
} from "../../components/ui";
import { useApprovalsStore } from "../../stores/approvals";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { RemoteWorkspaceDialog } from "./RemoteWorkspaceDialog";
import { TaskRow } from "./TaskRow";
import { groupTasks, pinnedGroupId, scratchGroupId } from "./task-groups";
import { WorkspaceRowMenu } from "./WorkspaceRowMenu";

function FilterMenuButton() {
  const filters = useUiStore((state) => state.sidebarFilters);
  const setFilters = useUiStore((state) => state.setSidebarFilters);
  const providers = useProvidersStore((state) => state.providers);
  const tasks = useTasksStore((state) => state.tasks);
  const providerNames = new Map([
    ...tasks.map((task) => [task.provider, task.provider] as const),
    ...providers.map(
      (provider) => [provider.id, provider.displayName || provider.id] as const,
    ),
  ]);
  const active = Boolean(
    filters.status || filters.provider || filters.showArchived,
  );

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <IconButton
          label="任务筛选选项"
          className="sidebar-section-icon"
          data-active={active || undefined}
        >
          <ListFilter size={13} />
        </IconButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">
        <DropdownMenu.Label className="ui-menu-label">
          Provider
        </DropdownMenu.Label>
        <DropdownMenu.RadioGroup
          value={filters.provider ?? ""}
          onValueChange={(provider) =>
            setFilters({ provider: provider || null })
          }
        >
          <DropdownMenu.RadioItem
            className="ui-menu-item ui-menu-check"
            value=""
          >
            <DropdownMenu.ItemIndicator>
              <Check size={13} />
            </DropdownMenu.ItemIndicator>
            全部 Provider
          </DropdownMenu.RadioItem>
          {[...providerNames].map(([id, name]) => (
            <DropdownMenu.RadioItem
              className="ui-menu-item ui-menu-check"
              value={id}
              key={id}
            >
              <DropdownMenu.ItemIndicator>
                <Check size={13} />
              </DropdownMenu.ItemIndicator>
              <ProviderDot provider={id} />
              {name}
            </DropdownMenu.RadioItem>
          ))}
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Separator className="ui-menu-separator" />
        <DropdownMenu.Label className="ui-menu-label">状态</DropdownMenu.Label>
        <DropdownMenu.RadioGroup
          value={filters.status ?? ""}
          onValueChange={(status) =>
            setFilters({ status: (status || null) as typeof filters.status })
          }
        >
          <DropdownMenu.RadioItem
            className="ui-menu-item ui-menu-check"
            value=""
          >
            <DropdownMenu.ItemIndicator>
              <Check size={13} />
            </DropdownMenu.ItemIndicator>
            全部状态
          </DropdownMenu.RadioItem>
          {Object.entries(taskStatusLabels).map(([value, label]) => (
            <DropdownMenu.RadioItem
              className="ui-menu-item ui-menu-check"
              value={value}
              key={value}
            >
              <DropdownMenu.ItemIndicator>
                <Check size={13} />
              </DropdownMenu.ItemIndicator>
              {label}
            </DropdownMenu.RadioItem>
          ))}
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Separator className="ui-menu-separator" />
        <DropdownMenu.CheckboxItem
          className="ui-menu-item ui-menu-check"
          checked={filters.showArchived}
          onCheckedChange={(showArchived) => setFilters({ showArchived })}
        >
          <DropdownMenu.ItemIndicator>
            <Check size={13} />
          </DropdownMenu.ItemIndicator>
          显示归档
        </DropdownMenu.CheckboxItem>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}

/** Codex-style minimalist sidebar with free-chat sessions above and project folders below. */
export function Sidebar() {
  const [remoteDialogOpen, setRemoteDialogOpen] = useState(false);
  const hosts = useSshHostsStore((state) => state.hosts);
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const pendingCount = useApprovalsStore((state) => state.pending.length);
  const inboxOpen = useApprovalsStore((state) => state.inboxOpen);
  const setInboxOpen = useApprovalsStore((state) => state.setInboxOpen);
  const {
    view,
    selectedTaskId,
    sidebarFilters,
    collapsedGroups,
    selectTask,
    toggleGroup,
    setSidebarFilters,
    setPaletteOpen,
    openCreateScheduleDialog,
  } = useUiStore();

  const groups = groupTasks(tasks, workspaces, sidebarFilters);
  const pinnedGroup = groups.find((group) => group.id === pinnedGroupId);
  const scratchGroup = groups.find((group) => group.id === scratchGroupId);
  const projectGroups = groups.filter(
    (group) => group.kind === "workspace" || group.kind === "other",
  );
  const hasActiveFilter = Boolean(
    sidebarFilters.query ||
      sidebarFilters.provider ||
      sidebarFilters.status ||
      sidebarFilters.showArchived,
  );

  return (
    <aside id="braid-sidebar" className="sidebar" aria-label="任务侧栏">
      <div className="sidebar-head">
        <span className="sidebar-brand">Braid</span>
        <div className="sidebar-head-actions">
          <IconButton
            label={
              pendingCount > 0
                ? `通知与审批（${pendingCount} 待审批）`
                : "通知与审批"
            }
            className="sidebar-head-icon"
            onClick={() => setInboxOpen(!inboxOpen)}
          >
            <Bell size={15} />
            {pendingCount > 0 && (
              <span className="sidebar-bell-dot" aria-hidden="true" />
            )}
          </IconButton>
          <IconButton
            id="braid-palette-trigger"
            label="搜索任务或执行命令"
            className="sidebar-head-icon"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={15} />
          </IconButton>
        </div>
      </div>

      <button
        type="button"
        className="sidebar-new-chat"
        data-active={view === "newTask" || undefined}
        onClick={() => newTask()}
      >
        <SquarePen size={15} aria-hidden="true" />
        <span>新聊天</span>
      </button>

      <button
        type="button"
        className="sidebar-new-chat sidebar-new-task"
        onClick={() => openCreateScheduleDialog()}
      >
        <CalendarClock size={15} aria-hidden="true" />
        <span>新建任务</span>
      </button>

      <ScrollArea className="sidebar-task-list">
        {pinnedGroup && (
          <section className="sidebar-section-list" aria-label="置顶">
            <div className="sidebar-section-header">
              <span>置顶</span>
            </div>
            {pinnedGroup.tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                selected={view === "main" && selectedTaskId === task.id}
                onSelect={() => selectTask(task.id)}
              />
            ))}
          </section>
        )}

        {scratchGroup && (
          <section className="sidebar-section-list" aria-label="自由会话">
            {scratchGroup.tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                selected={view === "main" && selectedTaskId === task.id}
                onSelect={() => selectTask(task.id)}
              />
            ))}
          </section>
        )}

        <div className="sidebar-section-header">
          <span>项目</span>
          <div className="sidebar-section-actions">
            <FilterMenuButton />
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <IconButton label="添加工作区" className="sidebar-section-icon">
                  <Plus size={14} />
                </IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Content align="end">
                <DropdownMenu.Item
                  onSelect={() => void addWorkspace().catch(reportError)}
                >
                  <Folder size={14} aria-hidden="true" />
                  <span>本地目录</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => setRemoteDialogOpen(true)}>
                  <Server size={14} aria-hidden="true" />
                  <span>SSH 远程目录</span>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          </div>
        </div>

        {hasActiveFilter && (
          <div className="sidebar-filter-banner" role="status">
            <span>已启用筛选</span>
            <button
              type="button"
              className="sidebar-filter-clear"
              onClick={() =>
                setSidebarFilters({
                  query: "",
                  provider: null,
                  status: null,
                  showArchived: false,
                })
              }
            >
              清除
            </button>
          </div>
        )}

        {projectGroups.map((group) => {
          const expanded = !collapsedGroups.includes(group.id);
          const sshHostId = group.workspace?.sshHostId;
          const hostName =
            hosts.find(({ id }) => id === sshHostId)?.name ?? sshHostId;
          const FolderIcon =
            expanded && group.tasks.length > 0 ? FolderOpen : Folder;
          return (
            <section
              key={group.id}
              className="sidebar-project-group"
              aria-label={group.label}
            >
              {group.workspace ? (
                <WorkspaceRowMenu
                  workspace={group.workspace}
                  expanded={expanded}
                  hasTasks={group.tasks.length > 0}
                  hostName={hostName ?? undefined}
                  onToggle={() => toggleGroup(group.id)}
                />
              ) : (
                <div className="sidebar-project-row">
                  <button
                    type="button"
                    className="sidebar-project-toggle"
                    aria-expanded={expanded}
                    title={group.label}
                    onClick={() => toggleGroup(group.id)}
                  >
                    <FolderIcon size={14} aria-hidden="true" />
                    <span className="sidebar-project-name">{group.label}</span>
                  </button>
                </div>
              )}
              {expanded && group.tasks.length > 0 && (
                <div className="sidebar-project-tasks">
                  {group.tasks.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      indented
                      selected={view === "main" && selectedTaskId === task.id}
                      onSelect={() => selectTask(task.id)}
                    />
                  ))}
                </div>
              )}
            </section>
          );
        })}

        {!projectGroups.length && !scratchGroup && !pinnedGroup && (
          <p className="sidebar-empty">
            {hasActiveFilter
              ? "没有匹配的会话"
              : "直接点上方「新聊天」即可对话，或点 + 添加项目"}
          </p>
        )}
      </ScrollArea>
      <RemoteWorkspaceDialog
        open={remoteDialogOpen}
        setOpen={setRemoteDialogOpen}
      />
    </aside>
  );
}
