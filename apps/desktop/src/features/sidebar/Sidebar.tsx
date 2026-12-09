import {
  Bell,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  FolderOpen,
  ListFilter,
  Plus,
  Search,
  Server,
  SquarePen,
} from "lucide-react";
import { type MouseEvent, useEffect, useMemo, useState } from "react";
import { addWorkspace, newTask, reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DropdownMenu,
  IconButton,
  ProviderDot,
  ScrollArea,
  taskStatusLabels,
  toast,
} from "../../components/ui";
import { useApprovalsStore } from "../../stores/approvals";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  type BulkMenuAction,
  hasSelectionModifier,
  pruneSidebarSelection,
  type SidebarSelection,
  selectSidebarRow,
} from "./multi-select";
import { RemoteWorkspaceDialog } from "./RemoteWorkspaceDialog";
import { TaskRow } from "./TaskRow";
import { groupTasks, pinnedGroupId, scratchGroupId } from "./task-groups";
import {
  forgetRemovedWorkspaceTasks,
  WorkspaceRowMenu,
} from "./WorkspaceRowMenu";

const SCRATCH_DEFAULT_VISIBLE = 5;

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

/** Lists pinned sessions, projects and project-free sessions in navigation order. */
export function Sidebar() {
  const [remoteDialogOpen, setRemoteDialogOpen] = useState(false);
  const [selection, setSelection] = useState<SidebarSelection | null>(null);
  const [confirmation, setConfirmation] = useState<SidebarSelection | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [scratchShowAll, setScratchShowAll] = useState(false);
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

  const groups = useMemo(
    () => groupTasks(tasks, workspaces, sidebarFilters),
    [tasks, workspaces, sidebarFilters],
  );
  const scratchGroup = groups.find((group) => group.id === scratchGroupId);
  const scratchExpanded = !collapsedGroups.includes(scratchGroupId);
  const hiddenScratchCount =
    (scratchGroup?.tasks.length ?? 0) - SCRATCH_DEFAULT_VISIBLE;
  const visibleScratchTasks = useMemo(
    () =>
      scratchExpanded && scratchGroup
        ? scratchGroup.tasks.slice(
            0,
            scratchShowAll ? undefined : SCRATCH_DEFAULT_VISIBLE,
          )
        : [],
    [scratchExpanded, scratchGroup, scratchShowAll],
  );
  const selectedOlderScratchId =
    (scratchGroup?.tasks.findIndex(({ id }) => id === selectedTaskId) ?? -1) >=
    SCRATCH_DEFAULT_VISIBLE
      ? selectedTaskId
      : null;
  useEffect(() => {
    if (!selectedOlderScratchId) return;
    setScratchShowAll(true);
    if (useUiStore.getState().collapsedGroups.includes(scratchGroupId)) {
      toggleGroup(scratchGroupId);
    }
  }, [selectedOlderScratchId, toggleGroup]);

  const visibleIds = useMemo(
    () => ({
      task: groups.flatMap((group) => {
        if (group.kind === "scratch") {
          return visibleScratchTasks.map(({ id }) => id);
        }
        if (group.kind !== "pinned" && collapsedGroups.includes(group.id)) {
          return [];
        }
        return group.tasks.map(({ id }) => id);
      }),
      workspace: groups.flatMap((group) =>
        group.workspace ? [group.workspace.id] : [],
      ),
    }),
    [groups, collapsedGroups, visibleScratchTasks],
  );
  useEffect(() => {
    setSelection(
      (current) =>
        current &&
        pruneSidebarSelection(current, new Set(visibleIds[current.kind])),
    );
  }, [visibleIds]);
  const selectedCount = selection?.ids.size ?? 0;
  useEffect(() => {
    if (!selectedCount || confirmation || busy) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) setSelection(null);
    }
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [selectedCount, confirmation, busy]);

  const pinnedGroup = groups.find((group) => group.id === pinnedGroupId);
  const projectGroups = groups.filter(
    (group) => group.kind === "workspace" || group.kind === "other",
  );
  const hasActiveFilter = Boolean(
    sidebarFilters.query.trim() ||
      sidebarFilters.provider ||
      sidebarFilters.status ||
      sidebarFilters.showArchived,
  );
  const isProjectSelection = selection?.kind === "workspace";
  const records = isProjectSelection ? workspaces : tasks;
  const selectionLabel = isProjectSelection ? "项目" : "会话";
  const archive = records.some(
    (item) => selection?.ids.has(item.id) && !item.archived,
  );
  const archiveLabel = archive ? "归档" : "取消归档";
  const removeLabel = isProjectSelection ? "移除" : "删除";
  const confirmProject = confirmation?.kind === "workspace";
  const confirmCount = confirmation?.ids.size ?? 0;
  const affectedTasks = confirmation
    ? tasks.filter((task) =>
        confirmation.ids.has(confirmProject ? task.workspaceId : task.id),
      )
    : [];
  const activeInConfirmation = affectedTasks.some(
    ({ status }) =>
      status === "running" ||
      status === "awaitingApproval" ||
      status === "starting",
  );
  const worktreeInConfirmation = affectedTasks.some(
    ({ worktree }) => worktree !== null,
  );

  function activateRow(
    kind: SidebarSelection["kind"],
    id: string,
    event: MouseEvent<HTMLButtonElement>,
    activate: () => void,
  ) {
    if (!busy) {
      setSelection((current) =>
        selectSidebarRow(current, kind, id, visibleIds[kind], event),
      );
    }
    if (!hasSelectionModifier(event)) activate();
  }

  async function applyBatch(
    target: SidebarSelection,
    operation: "archive" | "remove",
  ) {
    if (busy) return;
    setBusy(true);
    const store =
      target.kind === "workspace"
        ? useWorkspacesStore.getState()
        : useTasksStore.getState();
    const ids = [...target.ids];
    const results = await Promise.allSettled(
      ids.map((id) =>
        operation === "remove"
          ? store.remove(id)
          : store.update(id, { archived: archive }),
      ),
    );
    const removed = new Set(
      ids.filter((_, index) => results[index].status === "fulfilled"),
    );
    if (operation === "remove" && removed.size) {
      if (target.kind === "workspace") {
        forgetRemovedWorkspaceTasks(removed);
      } else {
        const ui = useUiStore.getState();
        if (ui.selectedTaskId && removed.has(ui.selectedTaskId)) {
          useUiStore.setState({ selectedTaskId: null });
          if (ui.view === "main" || ui.view === "review") ui.openNewTask(null);
        }
      }
    }
    const label = operation === "archive" ? archiveLabel : removeLabel;
    const failures = results.flatMap((result, index) => {
      if (result.status !== "rejected") return [];
      const item = records.find(({ id }) => id === ids[index]);
      const name = item && ("title" in item ? item.title : item.name);
      const reason = result.reason;
      const message =
        reason && typeof reason === "object" && "message" in reason
          ? reason.message
          : reason;
      return [`${name ?? ids[index]}（${String(message)}）`];
    });
    if (failures.length) {
      toast(
        `${label}成功 ${removed.size} 个，失败 ${failures.length} 个：${failures.join("、")}`,
        "error",
      );
    } else {
      toast(`已${label} ${ids.length} 个${selectionLabel}`);
    }
    setConfirmation(null);
    setSelection(null);
    setBusy(false);
  }

  const actions: BulkMenuAction[] = selection
    ? [
        {
          label: `${archiveLabel}所选 ${selectedCount} 个${selectionLabel}`,
          run: () => void applyBatch(selection, "archive"),
          disabled: busy,
        },
        {
          label: `${removeLabel}所选 ${selectedCount} 个${selectionLabel}…`,
          run: () => setConfirmation(selection),
          danger: true,
          disabled: busy,
        },
        { label: "取消多选", run: () => setSelection(null), disabled: busy },
      ]
    : [];
  function bulkActionsFor(kind: SidebarSelection["kind"], id: string) {
    return selection?.kind === kind && selection.ids.has(id)
      ? actions
      : undefined;
  }
  function renderTask(task: (typeof tasks)[number], indented = false) {
    return (
      <TaskRow
        key={task.id}
        task={task}
        indented={indented}
        selected={view === "main" && selectedTaskId === task.id}
        bulkActions={bulkActionsFor("task", task.id)}
        onSelect={(event) =>
          activateRow("task", task.id, event, () => selectTask(task.id))
        }
      />
    );
  }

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
            {pinnedGroup.tasks.map((task) => renderTask(task))}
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
          const FolderIcon = expanded ? FolderOpen : Folder;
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
                  hostName={hostName ?? undefined}
                  bulkActions={bulkActionsFor("workspace", group.id)}
                  onToggle={(event) =>
                    activateRow("workspace", group.id, event, () =>
                      toggleGroup(group.id),
                    )
                  }
                />
              ) : (
                <div className="sidebar-project-row">
                  <button
                    type="button"
                    className="sidebar-project-toggle"
                    aria-expanded={expanded}
                    title={group.label}
                    onClick={() => {
                      if (!busy) setSelection(null);
                      toggleGroup(group.id);
                    }}
                  >
                    <FolderIcon size={14} aria-hidden="true" />
                    <span className="sidebar-project-name">{group.label}</span>
                  </button>
                </div>
              )}
              {expanded && (
                <div className="sidebar-project-tasks">
                  {group.tasks.length ? (
                    group.tasks.map((task) => renderTask(task, true))
                  ) : (
                    <div className="sidebar-project-empty">
                      {hasActiveFilter ? "无匹配会话" : "暂无聊天"}
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })}

        {scratchGroup && (
          <section
            className="sidebar-scratch-section"
            aria-label={scratchGroup.label}
          >
            <button
              type="button"
              className="sidebar-project-toggle sidebar-scratch-toggle"
              aria-label={`${scratchGroup.label}，${scratchGroup.tasks.length} 个会话`}
              aria-expanded={scratchExpanded}
              onClick={() => {
                setSelection(null);
                toggleGroup(scratchGroupId);
              }}
            >
              {scratchExpanded ? (
                <ChevronDown size={13} aria-hidden="true" />
              ) : (
                <ChevronRight size={13} aria-hidden="true" />
              )}
              <span className="sidebar-project-name">{scratchGroup.label}</span>
              <span className="sidebar-scratch-count">
                {scratchGroup.tasks.length}
              </span>
            </button>
            {visibleScratchTasks.map((task) => renderTask(task, true))}
            {scratchExpanded && hiddenScratchCount > 0 && (
              <button
                type="button"
                className="sidebar-scratch-more"
                aria-expanded={scratchShowAll}
                onClick={() => setScratchShowAll(!scratchShowAll)}
              >
                {scratchShowAll ? (
                  <ChevronUp size={13} aria-hidden="true" />
                ) : (
                  <ChevronDown size={13} aria-hidden="true" />
                )}
                {scratchShowAll
                  ? "收起"
                  : `展开其余 ${hiddenScratchCount} 个会话`}
              </button>
            )}
          </section>
        )}

        {!projectGroups.length && !scratchGroup && !pinnedGroup && (
          <p className="sidebar-empty">
            {hasActiveFilter
              ? "没有匹配的会话"
              : "直接点上方「新聊天」即可对话，或点 + 添加项目"}
          </p>
        )}
      </ScrollArea>
      {selectedCount > 0 && (
        <section className="sidebar-batch" aria-label="批量操作">
          <span role="status">
            已选 {selectedCount} 个{selectionLabel}
          </span>
          <div className="sidebar-batch-actions">
            <Button disabled={busy} onClick={actions[0].run}>
              {archiveLabel}
            </Button>
            <Button variant="danger" disabled={busy} onClick={actions[1].run}>
              {removeLabel}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={actions[2].run}>
              取消
            </Button>
          </div>
        </section>
      )}
      <Dialog.Root
        open={Boolean(confirmation)}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmation(null);
        }}
      >
        <Dialog.Content>
          <Dialog.Title>
            {confirmProject ? "移除" : "删除"} {confirmCount} 个
            {confirmProject ? "项目" : "会话"}
          </Dialog.Title>
          <Dialog.Description>
            {confirmProject
              ? `从 Braid 移除这 ${confirmCount} 个项目记录及其关联任务。硬盘上的项目目录及其文件会保留。`
              : `将删除这 ${confirmCount} 个会话。此操作无法撤销。`}
            {activeInConfirmation && " 其中运行中或待审批的会话将一并终止。"}
            {worktreeInConfirmation &&
              " 关联任务的独立 Git Worktree 将被清理，其中的未提交改动可能丢失。"}
          </Dialog.Description>
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <Button disabled={busy}>取消</Button>
            </Dialog.Close>
            <Button
              variant="danger"
              disabled={busy || !confirmation}
              onClick={() => {
                if (confirmation) void applyBatch(confirmation, "remove");
              }}
            >
              {confirmProject ? "确认移除" : "确认删除"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
      <RemoteWorkspaceDialog
        open={remoteDialogOpen}
        setOpen={setRemoteDialogOpen}
      />
    </aside>
  );
}
