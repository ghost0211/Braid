import type {
  BoardViewMode,
  PendingApproval,
  Task,
  TaskStatus,
} from "@braid/protocol-ts";
import { Columns3, List, RotateCw, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, ProviderDot, StatusIcon } from "../../components/ui";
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
import "./board.css";

const columns = [
  { id: "running", label: "运行中", status: "running" },
  { id: "approval", label: "待审批", status: "awaitingApproval" },
  { id: "unread", label: "待查看", status: "idle" },
  { id: "idle", label: "空闲", status: "idle" },
  { id: "failed", label: "失败", status: "failed" },
] as const;

type Column = (typeof columns)[number];

export function isTaskRunning(status: TaskStatus) {
  return status === "starting" || status === "running";
}

function columnFor(task: Task): Column["id"] {
  if (isTaskRunning(task.status)) return "running";
  if (task.status === "awaitingApproval") return "approval";
  if (task.status === "failed") return "failed";
  return task.unread ? "unread" : "idle";
}

function elapsed(since: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分${seconds % 60}秒`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}小时` : `${Math.floor(hours / 24)}天`;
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
  const turn = useTranscriptStore((state) =>
    state.tasks[task.id]?.turns.at(-1),
  );
  const isRunning = isTaskRunning(task.status);
  const since =
    request?.requestedAt ??
    (isRunning ? turn?.startedAt : turn?.completedAt) ??
    task.updatedAt;
  const age = elapsed(since, now);
  const label = request ? `等待 ${age}` : isRunning ? age : `${age}前`;
  return (
    <time
      dateTime={new Date(since).toISOString()}
      title={new Date(since).toLocaleString()}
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
  const [busy, setBusy] = useState(false);
  const canStop =
    isTaskRunning(task.status) || task.status === "awaitingApproval";
  const canRetry = task.status === "failed";
  if (!canStop && !canRetry) return null;
  const Icon = canStop ? Square : RotateCw;
  return (
    <Button
      className={canStop ? "board-stop" : undefined}
      aria-label={`${canStop ? "停止" : "重试"} ${task.title}`}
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
      {canStop ? "停止" : "重试"}
    </Button>
  );
}

function DiffSummary({ task }: { task: Task }) {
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
      {files} 文件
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
  return (
    <tr>
      <td>
        <span className="board-row-status">
          <StatusIcon status={task.status} unread={task.unread} />
          {column.label}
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

  return (
    <section className="board" aria-labelledby="board-title">
      <header className="board-header">
        <h1 id="board-title">看板</h1>
        <select
          aria-label="Workspace 筛选"
          value={workspaceId}
          onChange={(event) => setWorkspaceFilter(event.target.value)}
        >
          <option value="">全部 Workspace</option>
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Provider 筛选"
          value={provider}
          onChange={(event) => setProviderFilter(event.target.value)}
        >
          <option value="">全部 Provider</option>
          {providers.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
        <fieldset className="board-layout" aria-label="看板视图">
          <Button
            aria-pressed={layout === "columns"}
            onClick={() => handleLayoutChange("columns")}
          >
            <Columns3 size={14} aria-hidden="true" />
            列视图
          </Button>
          <Button
            aria-pressed={layout === "table"}
            onClick={() => handleLayoutChange("table")}
          >
            <List size={14} aria-hidden="true" />
            紧凑表格
          </Button>
        </fieldset>
      </header>
      {!ready ? (
        <p className="board-empty" role="status">
          正在加载任务…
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
                {column.label} <span>{group.length}</span>
              </h2>
              {group.length === 0 && <p className="board-empty">暂无任务</p>}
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
                {[
                  "状态",
                  "任务",
                  "Provider",
                  "最新进度",
                  "时间",
                  "改动",
                  "操作",
                ].map((label) => (
                  <th key={label} scope="col">
                    {label}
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
                    暂无匹配任务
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
