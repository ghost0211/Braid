import type { BoardViewMode, PendingApproval, Task } from "@braid/protocol-ts";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns3,
  LayoutGrid,
  List,
  Plus,
  RotateCw,
  Square,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { newTask, reportError } from "../../app/actions";
import {
  Button,
  EmptyState,
  ProviderDot,
  StatusIcon,
  WorkspaceHeader,
} from "../../components/ui";
import {
  formatDateTime,
  formatElapsedCompact,
  type MessageKey,
  useI18n,
  useT,
} from "../../i18n";
import { api } from "../../lib/ipc";
import { useApprovalsStore } from "../../stores/approvals";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useTasksStore } from "../../stores/tasks";
import {
  useLastActivityText,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { ApprovalCard } from "../approvals";
import { isTaskRunning } from "./task-status";
import "./board.css";

const columns = [
  { id: "running", labelKey: "board.col.running", status: "running" },
  {
    id: "approval",
    labelKey: "board.col.approval",
    status: "awaitingApproval",
  },
  { id: "unread", labelKey: "board.col.unread", status: "idle" },
  { id: "idle", labelKey: "board.col.idle", status: "idle" },
  { id: "failed", labelKey: "board.col.failed", status: "failed" },
] as const satisfies readonly {
  id: string;
  labelKey: MessageKey;
  status: Task["status"];
}[];

type Column = (typeof columns)[number];

function columnFor(task: Task): Column["id"] {
  if (isTaskRunning(task.status)) return "running";
  if (task.status === "awaitingApproval") return "approval";
  if (task.status === "failed") return "failed";
  return task.unread ? "unread" : "idle";
}

function TaskProgress({ task }: { task: Task }) {
  const hasTranscript = useTranscriptStore((state) =>
    Boolean(state.tasks[task.id]),
  );
  const live = isTaskRunning(task.status) || task.status === "awaitingApproval";
  const latest = useLastActivityText(live || hasTranscript ? task.id : null);
  const activity = latest || task.lastActivity;
  return (
    <span className="board-progress" title={activity || undefined}>
      {activity || "—"}
    </span>
  );
}

function TaskTime({
  task,
  request,
  now,
}: {
  task: Task;
  request?: PendingApproval;
  now: number;
}) {
  const { locale, t } = useI18n();
  const turn = useTranscriptStore((state) =>
    state.tasks[task.id]?.turns.at(-1),
  );
  const isRunning = isTaskRunning(task.status);
  const since =
    request?.requestedAt ??
    (isRunning ? turn?.startedAt : turn?.completedAt) ??
    task.updatedAt;
  const age = formatElapsedCompact(since, now, locale);
  const label = request
    ? t("time.waiting", { age })
    : isRunning
      ? age
      : t("time.ago", { age });
  return (
    <time
      dateTime={new Date(since).toISOString()}
      title={formatDateTime(
        since,
        {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        },
        locale,
      )}
    >
      {label}
    </time>
  );
}

function BoardApproval({ request }: { request: PendingApproval }) {
  const itemId = useTranscriptStore(
    (state) =>
      state.tasks[request.taskId]?.pendingPermissions.find(
        (item) => item.requestId === request.requestId,
      )?.itemId ?? null,
  );
  return (
    <div className="board-approval">
      <ApprovalCard {...request} itemId={itemId} resolution={null} />
    </div>
  );
}

function TaskActions({ task }: { task: Task }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const canStop =
    isTaskRunning(task.status) || task.status === "awaitingApproval";
  const canRetry = task.status === "failed";
  if (!canStop && !canRetry) return null;
  const Icon = canStop ? Square : RotateCw;
  const actionLabel = canStop ? t("common.stop") : t("common.retry");
  return (
    <Button
      className={canStop ? "board-stop" : undefined}
      aria-label={t("board.actionAria", {
        action: actionLabel,
        title: task.title,
      })}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        const action = canStop
          ? useTasksStore.getState().cancel(task.id)
          : api.taskRetry(task.id);
        void action.catch(reportError).finally(() => setBusy(false));
      }}
    >
      <Icon size={12} aria-hidden="true" />
      {actionLabel}
    </Button>
  );
}

function DiffSummary({ task }: { task: Task }) {
  const t = useT();
  const { additions, deletions, files } = task.diffStats;
  return (
    <span className="board-diff">
      {files > 0 && (
        <>
          <span className="board-add">+{additions}</span>{" "}
          <span className="board-del">−{deletions}</span>
          {" · "}
        </>
      )}
      {t("board.filesCount", { count: files })}
    </span>
  );
}

interface BoardTaskProps {
  task: Task;
  workspace: string;
  providerName: string;
  requests: PendingApproval[];
  now: number;
}

function TaskContext({
  task,
  workspace,
}: Pick<BoardTaskProps, "task" | "workspace">) {
  const branch = task.worktree?.branch;
  return (
    <span
      className="board-context"
      title={branch ? `${workspace} · ${branch}` : workspace}
    >
      {workspace}
      {branch && ` · ⎇ ${branch}`}
    </span>
  );
}

function BoardCard({
  task,
  workspace,
  providerName,
  requests,
  now,
}: BoardTaskProps) {
  return (
    <article className="board-card" data-column={columnFor(task)}>
      <div className="board-card-top">
        <span className="board-provider">
          <ProviderDot provider={task.provider} /> {providerName}
          {task.model && ` · ${task.model}`}
        </span>
        <TaskTime task={task} request={requests[0]} now={now} />
      </div>
      <button
        className="board-open"
        type="button"
        title={task.title}
        onClick={() => useUiStore.getState().selectTask(task.id)}
      >
        {task.title}
        <TaskContext task={task} workspace={workspace} />
        <TaskProgress task={task} />
      </button>
      {requests.map((request) => (
        <BoardApproval key={request.requestId} request={request} />
      ))}
      <div className="board-card-footer">
        <DiffSummary task={task} />
        <TaskActions task={task} />
      </div>
    </article>
  );
}

function BoardRow({
  task,
  workspace,
  providerName,
  requests,
  now,
  column,
}: BoardTaskProps & { column: Column }) {
  const t = useT();
  return (
    <tr>
      <td className="board-col-status">
        <span className="board-row-status">
          <StatusIcon status={task.status} unread={task.unread} />
          {t(column.labelKey)}
        </span>
      </td>
      <td>
        <button
          className="board-open"
          type="button"
          onClick={() => useUiStore.getState().selectTask(task.id)}
        >
          {task.title}
          <TaskContext task={task} workspace={workspace} />
        </button>
      </td>
      <td>
        <span className="board-provider">
          <ProviderDot provider={task.provider} /> {providerName}
          {task.model && ` · ${task.model}`}
        </span>
      </td>
      <td>
        <TaskProgress task={task} />
      </td>
      <td>
        <TaskTime task={task} request={requests[0]} now={now} />
      </td>
      <td>
        <DiffSummary task={task} />
      </td>
      <td className="board-row-actions">
        {requests.map((request) => (
          <BoardApproval key={request.requestId} request={request} />
        ))}
        <TaskActions task={task} />
      </td>
    </tr>
  );
}

/** Live task board across workspaces and providers. */
export function BoardView() {
  const t = useT();
  const tasks = useTasksStore((state) => state.tasks);
  const ready = useTasksStore((state) => state.ready);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const providerInfos = useProvidersStore((state) => state.providers);
  const pending = useApprovalsStore((state) => state.pending);
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const defaultBoardView = useSettingsStore(
    (state) => state.settings.defaultBoardView,
  );
  const [layout, setLayout] = useState<BoardViewMode>(defaultBoardView);
  const columnsRef = useRef<HTMLDivElement>(null);
  const [scrollOverflow, setScrollOverflow] = useState({
    left: false,
    right: false,
  });
  useEffect(() => {
    setLayout(defaultBoardView);
  }, [defaultBoardView]);
  const handleLayoutChange = (next: BoardViewMode) => {
    setLayout(next);
    if (next !== useSettingsStore.getState().settings.defaultBoardView) {
      void useSettingsStore
        .getState()
        .save({ defaultBoardView: next })
        .catch(reportError);
    }
  };
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  const workspaceNames = new Map(
    workspaces.map((workspace) => [workspace.id, workspace.name]),
  );
  const providerNames = useMemo(
    () =>
      new Map(
        providerInfos.map((info) => [info.id, info.displayName || info.id]),
      ),
    [providerInfos],
  );
  const providers = [
    ...new Set(
      tasks.filter((task) => !task.archived).map((task) => task.provider),
    ),
  ].sort((a, b) =>
    (providerNames.get(a) ?? a).localeCompare(providerNames.get(b) ?? b),
  );
  const workspaceId = workspaceNames.has(workspaceFilter)
    ? workspaceFilter
    : "";
  const provider = providers.includes(providerFilter) ? providerFilter : "";
  const hasFilters = Boolean(workspaceId || provider);
  const grouped = useMemo(() => {
    const matches = tasks
      .filter(
        (task) =>
          !task.archived &&
          (!workspaceId || task.workspaceId === workspaceId) &&
          (!provider || task.provider === provider),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return columns.map((column) => ({
      column,
      tasks: matches.filter((task) => columnFor(task) === column.id),
    }));
  }, [tasks, workspaceId, provider]);
  const totalVisibleTasks = grouped.reduce(
    (sum, entry) => sum + entry.tasks.length,
    0,
  );

  const updateScrollOverflow = useCallback(() => {
    const node = columnsRef.current;
    if (!node) {
      setScrollOverflow((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    const maxScroll = Math.max(0, node.scrollWidth - node.clientWidth);
    const left = node.scrollLeft > 4;
    const right = maxScroll - node.scrollLeft > 4;
    setScrollOverflow((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    if (!ready || layout !== "columns" || totalVisibleTasks === 0) {
      setScrollOverflow((prev) =>
        prev.left || prev.right ? { left: false, right: false } : prev,
      );
      return;
    }
    updateScrollOverflow();
    const node = columnsRef.current;
    if (!node) return;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateScrollOverflow);
      observer.observe(node);
    }
    window.addEventListener("resize", updateScrollOverflow);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateScrollOverflow);
    };
  }, [ready, layout, totalVisibleTasks, updateScrollOverflow]);

  function scrollColumnsBy(delta: number) {
    const node = columnsRef.current;
    if (!node) return;
    if (typeof node.scrollBy === "function") {
      node.scrollBy({ left: delta, behavior: "smooth" });
    } else {
      node.scrollLeft += delta;
    }
    updateScrollOverflow();
  }

  const requests = new Map<string, PendingApproval[]>();
  for (const request of pending) {
    const group = requests.get(request.taskId);
    if (group) group.push(request);
    else requests.set(request.taskId, [request]);
  }

  const propsFor = (task: Task, column: Column) => ({
    task,
    now,
    workspace: workspaceNames.get(task.workspaceId) ?? task.workspaceId,
    providerName: providerNames.get(task.provider) ?? task.provider,
    requests: column.id === "approval" ? (requests.get(task.id) ?? []) : [],
  });

  const tableHeaders: readonly MessageKey[] = [
    "board.table.status",
    "board.table.task",
    "board.table.provider",
    "board.table.progress",
    "board.table.time",
    "board.table.changes",
    "board.table.actions",
  ];

  return (
    <section className="board" aria-labelledby="board-title">
      <WorkspaceHeader
        className="board-header"
        icon={<LayoutGrid size={16} aria-hidden="true" />}
        title={t("board.title")}
        titleId="board-title"
        actions={
          <>
            <div className="board-filter-select-wrap">
              <select
                className="board-filter-select"
                aria-label={t("board.filterWorkspace")}
                value={workspaceId}
                onChange={(event) => setWorkspaceFilter(event.target.value)}
              >
                <option value="">{t("board.allWorkspaces")}</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={13}
                className="board-filter-select-chevron"
                aria-hidden="true"
              />
            </div>
            <div className="board-filter-select-wrap">
              <select
                className="board-filter-select"
                aria-label={t("board.filterProvider")}
                value={provider}
                onChange={(event) => setProviderFilter(event.target.value)}
              >
                <option value="">{t("board.allProviders")}</option>
                {providers.map((id) => (
                  <option key={id} value={id}>
                    {providerNames.get(id) ?? id}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={13}
                className="board-filter-select-chevron"
                aria-hidden="true"
              />
            </div>
            <fieldset className="board-layout" aria-label={t("board.viewAria")}>
              <Button
                variant="ghost"
                aria-pressed={layout === "columns"}
                onClick={() => handleLayoutChange("columns")}
              >
                <Columns3 size={13} aria-hidden="true" />
                {t("board.viewColumns")}
              </Button>
              <Button
                variant="ghost"
                aria-pressed={layout === "table"}
                onClick={() => handleLayoutChange("table")}
              >
                <List size={13} aria-hidden="true" />
                {t("board.viewTable")}
              </Button>
            </fieldset>
          </>
        }
      />
      {!ready ? (
        <p className="board-empty" role="status">
          {t("board.loading")}
        </p>
      ) : totalVisibleTasks === 0 ? (
        <div className="board-empty-state">
          <EmptyState
            icon={<LayoutGrid size={24} aria-hidden="true" />}
            title={
              hasFilters
                ? t("board.emptyFilteredTitle")
                : t("board.emptyAllTitle")
            }
          >
            <p>
              {hasFilters
                ? t("board.emptyFilteredDesc")
                : t("board.emptyAllDesc")}
            </p>
            <div className="board-empty-actions">
              {hasFilters && (
                <Button
                  onClick={() => {
                    setWorkspaceFilter("");
                    setProviderFilter("");
                  }}
                >
                  {t("board.clearFilters")}
                </Button>
              )}
              <Button
                variant="primary"
                onClick={() => newTask(workspaceId || null)}
              >
                <Plus size={14} aria-hidden="true" />
                {t("board.emptyNewChat")}
              </Button>
            </div>
          </EmptyState>
        </div>
      ) : layout === "columns" ? (
        <div
          className="board-columns-wrap"
          data-overflow-left={scrollOverflow.left || undefined}
          data-overflow-right={scrollOverflow.right || undefined}
        >
          {(scrollOverflow.left || scrollOverflow.right) && (
            <div className="board-overflow-bar" role="status">
              <span>{t("board.overflowHint")}</span>
              <button
                type="button"
                className="board-overflow-table-btn"
                onClick={() => handleLayoutChange("table")}
              >
                {t("board.switchToTableShort")}
              </button>
            </div>
          )}
          <div className="board-columns-stage">
            {scrollOverflow.left && (
              <button
                type="button"
                className="board-scroll-btn board-scroll-btn--left"
                aria-label={t("board.scrollLeftAria")}
                onClick={() => scrollColumnsBy(-240)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
            )}
            <div
              ref={columnsRef}
              className="board-columns"
              onScroll={updateScrollOverflow}
            >
              {grouped.map(({ column, tasks: group }) => (
                <section
                  key={column.id}
                  className="board-column"
                  data-empty={group.length === 0 || undefined}
                  aria-labelledby={`board-${column.id}`}
                >
                  <h2 id={`board-${column.id}`}>
                    <StatusIcon
                      status={column.status}
                      unread={column.id === "unread"}
                    />
                    {t(column.labelKey)} <span>{group.length}</span>
                  </h2>
                  {group.length === 0 && (
                    <p className="board-empty">{t("board.emptyColumn")}</p>
                  )}
                  {group.map((task) => (
                    <BoardCard key={task.id} {...propsFor(task, column)} />
                  ))}
                </section>
              ))}
            </div>
            {scrollOverflow.right && (
              <button
                type="button"
                className="board-scroll-btn board-scroll-btn--right"
                aria-label={t("board.scrollRightAria")}
                onClick={() => scrollColumnsBy(240)}
              >
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="board-table-scroll">
          <table className="board-table">
            <thead>
              <tr>
                {tableHeaders.map((key) => (
                  <th
                    key={key}
                    scope="col"
                    className={
                      key === "board.table.status"
                        ? "board-col-status"
                        : key === "board.table.actions"
                          ? "board-col-actions"
                          : undefined
                    }
                  >
                    {t(key)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {grouped.flatMap(({ column, tasks: group }) =>
                group.map((task) => (
                  <BoardRow
                    key={task.id}
                    column={column}
                    {...propsFor(task, column)}
                  />
                )),
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
