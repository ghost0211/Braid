import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  ListFilter,
  Plus,
  Search,
  Server,
  SquarePen,
} from "lucide-react";
import {
  type CSSProperties,
  type MouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { addWorkspace, newTask, reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DropdownMenu,
  IconButton,
  ProviderDot,
  ScrollArea,
  StatusIcon,
  taskStatusLabels,
  toast,
} from "../../components/ui";
import { useI18n, useT } from "../../i18n";
import {
  clampScratchPaneHeight,
  DEFAULT_SCRATCH_PANE_HEIGHT,
  loadLayoutPrefs,
  MAX_SCRATCH_PANE_HEIGHT,
  MIN_SCRATCH_PANE_HEIGHT,
  saveLayoutPrefs,
} from "../../stores/layout-prefs";
import { useProvidersStore } from "../../stores/providers";
import { useSchedulesStore } from "../../stores/schedules";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { SidebarBotsSection } from "../bot-shell/SidebarBotsSection";
import { ProjectFolderIcon } from "./FolderIcons";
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
const SCRATCH_RESIZE_STEP = 16;

function FilterMenuButton() {
  const t = useT();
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
          label={t("sidebar.filterOptions")}
          className="sidebar-section-icon"
          data-active={active || undefined}
        >
          <ListFilter size={13} aria-hidden="true" />
        </IconButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">
        <DropdownMenu.Label className="ui-menu-label">
          {t("sidebar.provider")}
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
              <Check size={13} aria-hidden="true" />
            </DropdownMenu.ItemIndicator>
            {t("sidebar.allProviders")}
          </DropdownMenu.RadioItem>
          {[...providerNames].map(([id, name]) => (
            <DropdownMenu.RadioItem
              className="ui-menu-item ui-menu-check"
              value={id}
              key={id}
            >
              <DropdownMenu.ItemIndicator>
                <Check size={13} aria-hidden="true" />
              </DropdownMenu.ItemIndicator>
              <ProviderDot provider={id} />
              {name}
            </DropdownMenu.RadioItem>
          ))}
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Separator className="ui-menu-separator" />
        <DropdownMenu.Label className="ui-menu-label">
          {t("sidebar.status")}
        </DropdownMenu.Label>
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
              <Check size={13} aria-hidden="true" />
            </DropdownMenu.ItemIndicator>
            {t("sidebar.allStatuses")}
          </DropdownMenu.RadioItem>
          {Object.entries(taskStatusLabels).map(([value, label]) => (
            <DropdownMenu.RadioItem
              className="ui-menu-item ui-menu-check"
              value={value}
              key={value}
            >
              <DropdownMenu.ItemIndicator>
                <Check size={13} aria-hidden="true" />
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
            <Check size={13} aria-hidden="true" />
          </DropdownMenu.ItemIndicator>
          {t("sidebar.showArchived")}
        </DropdownMenu.CheckboxItem>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}

/** Lists pinned sessions, projects and project-free sessions in navigation order. */
export function Sidebar() {
  const { locale, t } = useI18n();
  const [remoteDialogOpen, setRemoteDialogOpen] = useState(false);
  const [selection, setSelection] = useState<SidebarSelection | null>(null);
  const [confirmation, setConfirmation] = useState<SidebarSelection | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [scratchShowAll, setScratchShowAll] = useState(false);
  const [scratchPaneHeight, setScratchPaneHeight] = useState(
    () => loadLayoutPrefs().scratchPaneHeight,
  );
  const [resizingScratch, setResizingScratch] = useState(false);
  const scratchScrollRef = useRef<HTMLDivElement | null>(null);
  const scratchDragRef = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
    lastHeight: number;
    moved: boolean;
  } | null>(null);
  const hosts = useSshHostsStore((state) => state.hosts);
  const schedules = useSchedulesStore((state) => state.schedules);
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const {
    view,
    selectedTaskId,
    sidebarFilters,
    collapsedGroups,
    selectTask,
    toggleGroup,
    setSidebarFilters,
    setPaletteOpen,
  } = useUiStore();

  const enabledScheduleCountByWorkspace = useMemo(() => {
    const counts = new Map<string, number>();
    for (const schedule of schedules) {
      if (!schedule.enabled || !schedule.workspaceId) continue;
      counts.set(
        schedule.workspaceId,
        (counts.get(schedule.workspaceId) ?? 0) + 1,
      );
    }
    return counts;
  }, [schedules]);

  const runningTaskCountByWorkspace = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) {
      if (
        task.archived ||
        (task.status !== "running" && task.status !== "starting")
      ) {
        continue;
      }
      counts.set(task.workspaceId, (counts.get(task.workspaceId) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);

  const groups = useMemo(
    () => groupTasks(tasks, workspaces, sidebarFilters, locale),
    [tasks, workspaces, sidebarFilters, locale],
  );
  const scratchGroup = groups.find((group) => group.id === scratchGroupId);
  const scratchRunningCount = useMemo(
    () =>
      (scratchGroup?.tasks ?? []).filter(
        (task) =>
          !task.archived &&
          (task.status === "running" || task.status === "starting"),
      ).length,
    [scratchGroup],
  );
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
  const selectionLabel = isProjectSelection
    ? t("sidebar.entity.project")
    : t("sidebar.entity.chat");
  const archive = records.some(
    (item) => selection?.ids.has(item.id) && !item.archived,
  );
  const archiveLabel = archive ? t("common.archive") : t("common.unarchive");
  const removeLabel = isProjectSelection
    ? t("common.remove")
    : t("common.delete");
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

  function commitScratchPaneHeight(next: number) {
    const clamped = clampScratchPaneHeight(next);
    setScratchPaneHeight(clamped);
    saveLayoutPrefs({ scratchPaneHeight: clamped });
  }

  function handleScratchResizePointerDown(
    event: ReactPointerEvent<HTMLHRElement>,
  ) {
    if (event.button !== 0) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      /* Synthetic test events or unsupported environments may ignore capture. */
    }
    const viewport = scratchScrollRef.current?.querySelector<HTMLElement>(
      ".ui-scroll-viewport",
    );
    const startHeight =
      viewport &&
      viewport.scrollHeight > viewport.clientHeight &&
      scratchPaneHeight - viewport.clientHeight > 2
        ? clampScratchPaneHeight(viewport.clientHeight)
        : scratchPaneHeight;
    scratchDragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight,
      lastHeight: scratchPaneHeight,
      moved: false,
    };
    setResizingScratch(true);
  }

  function handleScratchResizePointerMove(
    event: ReactPointerEvent<HTMLHRElement>,
  ) {
    const drag = scratchDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.clientY === drag.startY && !drag.moved) return;
    drag.moved = true;
    const next = clampScratchPaneHeight(
      drag.startHeight + (drag.startY - event.clientY),
    );
    drag.lastHeight = next;
    setScratchPaneHeight(next);
  }

  function finishScratchResize(
    event: ReactPointerEvent<HTMLHRElement>,
    persist: boolean,
  ) {
    const drag = scratchDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    scratchDragRef.current = null;
    setResizingScratch(false);
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* Ignore release errors if pointer capture was already lost. */
    }
    if (persist && drag.moved) {
      saveLayoutPrefs({ scratchPaneHeight: drag.lastHeight });
    }
  }

  function handleScratchResizeKeyDown(
    event: ReactKeyboardEvent<HTMLHRElement>,
  ) {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      commitScratchPaneHeight(scratchPaneHeight + SCRATCH_RESIZE_STEP);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      commitScratchPaneHeight(scratchPaneHeight - SCRATCH_RESIZE_STEP);
    } else if (event.key === "Home") {
      event.preventDefault();
      commitScratchPaneHeight(MIN_SCRATCH_PANE_HEIGHT);
    } else if (event.key === "End") {
      event.preventDefault();
      commitScratchPaneHeight(MAX_SCRATCH_PANE_HEIGHT);
    }
  }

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
      return [
        t("sidebar.batch.failureItem", {
          name: name ?? ids[index],
          reason: String(message),
        }),
      ];
    });
    if (failures.length) {
      toast(
        t("sidebar.batch.partialFailure", {
          action: label,
          ok: removed.size,
          failed: failures.length,
          details: failures.join(locale === "zh-CN" ? "、" : ", "),
        }),
        "error",
      );
    } else {
      toast(
        t("sidebar.batch.success", {
          action: label,
          count: ids.length,
          entity: selectionLabel,
        }),
      );
    }
    setConfirmation(null);
    setSelection(null);
    setBusy(false);
  }

  const actions: BulkMenuAction[] = selection
    ? [
        {
          label: t("sidebar.batch.actionArchive", {
            action: archiveLabel,
            count: selectedCount,
            entity: selectionLabel,
          }),
          run: () => void applyBatch(selection, "archive"),
          disabled: busy,
        },
        {
          label: t("sidebar.batch.actionRemove", {
            action: removeLabel,
            count: selectedCount,
            entity: selectionLabel,
          }),
          run: () => setConfirmation(selection),
          danger: true,
          disabled: busy,
        },
        {
          label: t("sidebar.batch.cancelMulti"),
          run: () => setSelection(null),
          disabled: busy,
        },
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
    <aside
      id="braid-sidebar"
      className="sidebar"
      aria-label={t("sidebar.aria")}
    >
      <div className="sidebar-head">
        <span className="sidebar-brand">Braid</span>
        <div className="sidebar-head-actions">
          <IconButton
            id="braid-palette-trigger"
            label={t("sidebar.searchTriggerAria")}
            className="sidebar-head-icon"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={15} aria-hidden="true" />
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
        <span>{t("sidebar.newChat")}</span>
      </button>

      <ScrollArea className="sidebar-projects-scroll">
        {pinnedGroup && (
          <section
            className="sidebar-section-list"
            aria-label={t("sidebar.pinned")}
          >
            <div className="sidebar-section-header">
              <span>{t("sidebar.pinned")}</span>
            </div>
            {pinnedGroup.tasks.map((task) => renderTask(task))}
          </section>
        )}

        <SidebarBotsSection />

        <div className="sidebar-section-header">
          <span>{t("sidebar.projects")}</span>
          <div className="sidebar-section-actions">
            <FilterMenuButton />
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <IconButton
                  label={t("sidebar.addProject")}
                  className="sidebar-section-icon"
                >
                  <Plus size={14} aria-hidden="true" />
                </IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Content align="end">
                <DropdownMenu.Item
                  onSelect={() => void addWorkspace().catch(reportError)}
                >
                  <Folder size={14} aria-hidden="true" />
                  <span>{t("sidebar.localFolder")}</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => setRemoteDialogOpen(true)}>
                  <Server size={14} aria-hidden="true" />
                  <span>{t("sidebar.sshRemoteFolder")}</span>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          </div>
        </div>

        {hasActiveFilter && (
          <div className="sidebar-filter-banner" role="status">
            <span>{t("sidebar.filterActive")}</span>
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
              {t("common.clear")}
            </button>
          </div>
        )}

        {projectGroups.map((group) => {
          const expanded = !collapsedGroups.includes(group.id);
          const sshHostId = group.workspace?.sshHostId;
          const hostName =
            hosts.find(({ id }) => id === sshHostId)?.name ?? sshHostId;
          const activeScheduleCount = group.workspace
            ? (enabledScheduleCountByWorkspace.get(group.workspace.id) ?? 0)
            : 0;
          const runningTaskCount = group.workspace
            ? (runningTaskCountByWorkspace.get(group.workspace.id) ?? 0)
            : group.tasks.filter(
                (task) =>
                  !task.archived &&
                  (task.status === "running" || task.status === "starting"),
              ).length;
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
                  activeScheduleCount={activeScheduleCount}
                  runningTaskCount={runningTaskCount}
                  bulkActions={bulkActionsFor("workspace", group.id)}
                  onToggle={(event) =>
                    activateRow("workspace", group.id, event, () =>
                      toggleGroup(group.id),
                    )
                  }
                />
              ) : (
                <div
                  className="sidebar-project-row"
                  data-running={runningTaskCount > 0 || undefined}
                  data-running-count={
                    runningTaskCount > 0 ? runningTaskCount : undefined
                  }
                >
                  <button
                    type="button"
                    className="sidebar-project-toggle"
                    aria-expanded={expanded}
                    title={
                      runningTaskCount > 0
                        ? `${group.label} · ${t("sidebar.workspace.runningTasksHint", { count: runningTaskCount })}`
                        : group.label
                    }
                    onClick={() => {
                      if (!busy) setSelection(null);
                      toggleGroup(group.id);
                    }}
                  >
                    <ProjectFolderIcon
                      expanded={expanded}
                      running={runningTaskCount > 0}
                      size={14}
                    />
                    <span className="sidebar-project-name">{group.label}</span>
                    {runningTaskCount > 0 && (
                      <span
                        className="sidebar-project-running"
                        title={t("sidebar.workspace.runningTasksHint", {
                          count: runningTaskCount,
                        })}
                      >
                        <StatusIcon status="running" />
                        {runningTaskCount > 1 && (
                          <span className="sidebar-project-running-count">
                            {runningTaskCount}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                </div>
              )}
              {expanded && (
                <div className="sidebar-project-tasks">
                  {group.tasks.length ? (
                    group.tasks.map((task) => renderTask(task, true))
                  ) : (
                    <div className="sidebar-project-empty">
                      {hasActiveFilter
                        ? t("sidebar.noMatchingChats")
                        : t("sidebar.noChats")}
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })}

        {!projectGroups.length && !scratchGroup && !pinnedGroup && (
          <p className="sidebar-empty">
            {hasActiveFilter
              ? t("sidebar.emptyFiltered")
              : t("sidebar.emptyDefault")}
          </p>
        )}
      </ScrollArea>

      {scratchGroup && (
        <section
          className="sidebar-scratch-dock"
          data-expanded={scratchExpanded}
          aria-label={scratchGroup.label}
          style={
            {
              "--scratch-pane-max-height": `${scratchPaneHeight}px`,
            } as CSSProperties
          }
        >
          {scratchExpanded && (
            <hr
              aria-label={t("sidebar.resizeScratchPane")}
              aria-controls="braid-scratch-scroll"
              aria-orientation="horizontal"
              aria-valuemin={MIN_SCRATCH_PANE_HEIGHT}
              aria-valuemax={MAX_SCRATCH_PANE_HEIGHT}
              aria-valuenow={scratchPaneHeight}
              tabIndex={0}
              className="sidebar-scratch-resizer"
              data-resizing={resizingScratch || undefined}
              onPointerDown={handleScratchResizePointerDown}
              onPointerMove={handleScratchResizePointerMove}
              onPointerUp={(event) => finishScratchResize(event, true)}
              onPointerCancel={(event) => finishScratchResize(event, true)}
              onLostPointerCapture={(event) => finishScratchResize(event, true)}
              onKeyDown={handleScratchResizeKeyDown}
              onDoubleClick={() =>
                commitScratchPaneHeight(DEFAULT_SCRATCH_PANE_HEIGHT)
              }
            />
          )}
          <div
            className="sidebar-scratch-header"
            data-running={scratchRunningCount > 0 || undefined}
            data-running-count={
              scratchRunningCount > 0 ? scratchRunningCount : undefined
            }
          >
            <button
              type="button"
              className="sidebar-project-toggle sidebar-scratch-toggle"
              aria-label={t("sidebar.scratchToggleAria", {
                label: scratchGroup.label,
                count: scratchGroup.tasks.length,
              })}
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
              {scratchRunningCount > 0 && (
                <span
                  className="sidebar-project-running"
                  data-testid="scratch-running-indicator"
                  title={t("sidebar.workspace.runningTasksHint", {
                    count: scratchRunningCount,
                  })}
                >
                  <StatusIcon status="running" />
                  {scratchRunningCount > 1 && (
                    <span className="sidebar-project-running-count">
                      {scratchRunningCount}
                    </span>
                  )}
                </span>
              )}
              <span className="sidebar-scratch-count">
                {scratchGroup.tasks.length}
              </span>
            </button>
          </div>
          {scratchExpanded && (
            <ScrollArea
              id="braid-scratch-scroll"
              className="sidebar-scratch-scroll"
              ref={scratchScrollRef}
            >
              <div className="sidebar-scratch-list">
                {visibleScratchTasks.map((task) => renderTask(task, true))}
                {hiddenScratchCount > 0 && (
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
                      ? t("common.collapse")
                      : t("sidebar.expandMoreChats", {
                          count: hiddenScratchCount,
                        })}
                  </button>
                )}
              </div>
            </ScrollArea>
          )}
        </section>
      )}
      {selectedCount > 0 && (
        <section className="sidebar-batch" aria-label={t("sidebar.batch.aria")}>
          <span role="status">
            {t("sidebar.batch.selected", {
              count: selectedCount,
              entity: selectionLabel,
            })}
          </span>
          <div className="sidebar-batch-actions">
            <Button disabled={busy} onClick={actions[0].run}>
              {archiveLabel}
            </Button>
            <Button variant="danger" disabled={busy} onClick={actions[1].run}>
              {removeLabel}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={actions[2].run}>
              {t("common.cancel")}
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
            {t("sidebar.batch.confirmTitle", {
              action: confirmProject ? t("common.remove") : t("common.delete"),
              count: confirmCount,
              entity: confirmProject
                ? t("sidebar.entity.project")
                : t("sidebar.entity.chat"),
            })}
          </Dialog.Title>
          <Dialog.Description>
            {confirmProject
              ? t("sidebar.batch.confirmProjectDesc", { count: confirmCount })
              : t("sidebar.batch.confirmChatDesc", { count: confirmCount })}
            {activeInConfirmation && t("sidebar.batch.confirmActiveWarn")}
            {worktreeInConfirmation && t("sidebar.batch.confirmWorktreeWarn")}
          </Dialog.Description>
          <div className="dialog-actions">
            <Dialog.Close asChild>
              <Button disabled={busy}>{t("common.cancel")}</Button>
            </Dialog.Close>
            <Button
              variant="danger"
              disabled={busy || !confirmation}
              onClick={() => {
                if (confirmation) void applyBatch(confirmation, "remove");
              }}
            >
              {confirmProject
                ? t("sidebar.batch.confirmRemoveBtn")
                : t("common.confirmDelete")}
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
