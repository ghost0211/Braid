import type { BoardViewMode, PendingApproval, Task } from "@braid/protocol-ts";
import { Columns3, List, RotateCw, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, ProviderDot, StatusIcon } from "../../components/ui";
import {
  formatDateTime,
  formatElapsedCompact,
  type MessageKey,
  useI18n,
  useT,
} from "../../i18n";
import { api } from "../../lib/ipc";
import { useApprovalsStore } from "../../stores/approvals";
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

function BoardCard({ task, workspace, requests, now }: BoardTaskProps) {
  return (
    <article className="board-card" data-column={columnFor(task)}>
      <div className="board-card-top">
        <span className="board-provider">
          <ProviderDot provider={task.provider} /> {task.provider}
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
  requests,
  now,
  column,
}: BoardTaskProps & { column: Column }) {
  const t = useT();
  return (
    <tr>
      <td>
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
          <ProviderDot provider={task.provider} /> {task.provider}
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
  const pending = useApprovalsStore((state) => state.pending);
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const defaultBoardView = useSettingsStore(
    (state) => state.settings.defaultBoardView,
  );
  const [layout, setLayout] = useState<BoardViewMode>(defaultBoardView);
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
  const providers = [
    ...new Set(
      tasks.filter((task) => !task.archived).map((task) => task.provider),
    ),
  ].sort();
  const workspaceId = workspaceNames.has(workspaceFilter)
    ? workspaceFilter
    : "";
  const provider = providers.includes(providerFilter) ? providerFilter : "";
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
      <header className="board-header">
        <h1 id="board-title">{t("board.title")}</h1>
        <select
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
        <select
          aria-label={t("board.filterProvider")}
          value={provider}
          onChange={(event) => setProviderFilter(event.target.value)}
        >
          <option value="">{t("sidebar.allProviders")}</option>
          {providers.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
        <fieldset className="board-layout" aria-label={t("board.viewAria")}>
          <Button
            aria-pressed={layout === "columns"}
            onClick={() => handleLayoutChange("columns")}
          >
            <Columns3 size={14} aria-hidden="true" />
            {t("board.viewColumns")}
          </Button>
          <Button
            aria-pressed={layout === "table"}
            onClick={() => handleLayoutChange("table")}
          >
            <List size={14} aria-hidden="true" />
            {t("board.viewTable")}
          </Button>
        </fieldset>
      </header>
      {!ready ? (
        <p className="board-empty" role="status">
          {t("board.loading")}
        </p>
      ) : layout === "columns" ? (
        <div className="board-columns">
          {grouped.map(({ column, tasks: group }) => (
            <section
              key={column.id}
              className="board-column"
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
      ) : (
        <div className="board-table-scroll">
          <table className="board-table">
            <thead>
              <tr>
                {tableHeaders.map((key) => (
                  <th key={key} scope="col">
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
              {grouped.every(({ tasks: group }) => group.length === 0) && (
                <tr>
                  <td colSpan={7} className="board-empty">
                    {t("board.emptyTable")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
