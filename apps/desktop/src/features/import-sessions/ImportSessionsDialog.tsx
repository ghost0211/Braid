import type { ExternalSessionInfo, Task } from "@braid/protocol-ts";
import { ArrowUpRight, LoaderCircle, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { registerCommand } from "../../app/commands";
import { Button, Dialog, IconButton } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import "./import-sessions.css";

const useImportSessions = create<{ open: boolean }>(() => ({ open: false }));

/** Opens the local history import dialog from the application menu or palette. */
export function openImportSessions() {
  useImportSessions.setState({ open: true });
}

type SourceFilter =
  | "all"
  | "antigravity-desktop"
  | "antigravity-cli"
  | "codex"
  | "opencode";

const sourceFilters: readonly {
  id: SourceFilter;
  name: string;
  providerId: string | null;
}[] = [
  { id: "all", name: "全部", providerId: null },
  {
    id: "antigravity-desktop",
    name: "Antigravity 桌面版",
    providerId: "agy",
  },
  { id: "antigravity-cli", name: "Antigravity CLI", providerId: "agy" },
  { id: "codex", name: "Codex", providerId: "codex" },
  { id: "opencode", name: "OpenCode", providerId: "opencode" },
];

function resolveSessionSource(session: ExternalSessionInfo): string {
  if (session.source) return session.source;
  if (session.provider === "agy") {
    return session.providerSessionId.startsWith("desktop:")
      ? "antigravity-desktop"
      : "antigravity-cli";
  }
  return session.provider;
}

function sourceDisplayName(session: ExternalSessionInfo): string {
  const source = resolveSessionSource(session);
  switch (source) {
    case "antigravity-desktop":
      return "Antigravity 桌面版";
    case "antigravity-cli":
      return "Antigravity CLI";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    default:
      return session.provider;
  }
}

const relativeTime = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });

function formatTime(timestamp: number | null) {
  if (timestamp === null) return "时间未知";
  const minutes = Math.trunc((timestamp - Date.now()) / 60_000);
  if (Math.abs(minutes) < 1) return "刚刚";
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, "minute");
  const hours = Math.trunc(minutes / 60);
  if (Math.abs(hours) < 24) return relativeTime.format(hours, "hour");
  return relativeTime.format(Math.trunc(hours / 24), "day");
}

function sessionKey(session: ExternalSessionInfo) {
  return JSON.stringify([session.provider, session.providerSessionId]);
}

function errorMessage(error: unknown) {
  if (typeof error === "object" && error && "message" in error) {
    return String(error.message);
  }
  return String(error);
}

function ImportSessionsContent() {
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore(
    (state) => state.activeWorkspaceId,
  );
  const current = workspaces.find(
    (workspace) => workspace.id === activeWorkspaceId,
  );
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [currentOnly, setCurrentOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [autoAdd, setAutoAdd] = useState(false);
  const [revision, setRevision] = useState(0);
  const [sessions, setSessions] = useState<ExternalSessionInfo[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState("");
  const [importError, setImportError] = useState("");
  const [result, setResult] = useState("");
  const workspaceId = currentOnly ? current?.id : undefined;
  const requestProviderId =
    sourceFilters.find((item) => item.id === sourceFilter)?.providerId ?? null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh reissues the scan with the current filters.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setScanError("");
    void api.providerListExternalSessions(requestProviderId, workspaceId).then(
      (entries) => {
        if (!active) return;
        setSessions(entries);
        setLoading(false);
      },
      (error) => {
        if (!active) return;
        setSessions([]);
        setScanError(errorMessage(error));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [requestProviderId, workspaceId, revision]);

  const needle = query.trim().toLocaleLowerCase();
  const visible = sessions.filter((session) => {
    if (
      sourceFilter !== "all" &&
      resolveSessionSource(session) !== sourceFilter
    ) {
      return false;
    }
    if (!needle) return true;
    return [session.title, session.cwd, sourceDisplayName(session)].some(
      (text) => text?.toLocaleLowerCase().includes(needle),
    );
  });
  const chosen = visible.filter(
    (session) =>
      !session.alreadyImportedTaskId && selected.has(sessionKey(session)),
  );
  const busy = pending.size > 0;

  function close() {
    useImportSessions.setState({ open: false });
  }

  function openTask(taskId: string) {
    close();
    useUiStore.getState().selectTask(taskId);
  }

  async function importSessions(
    rows: ExternalSessionInfo[],
    openWhenDone: boolean,
  ) {
    if (busy || rows.length === 0) return;
    setPending(new Set(rows.map(sessionKey)));
    setImportError("");
    setResult("");
    const completed = new Map<string, Task>();
    const failures: string[] = [];
    for (const session of rows) {
      const key = sessionKey(session);
      try {
        const task = await api.taskImportExternalSession({
          provider: session.provider,
          providerSessionId: session.providerSessionId,
          title: session.title,
          cwd: session.cwd,
          autoAddWorkspace: autoAdd,
        });
        completed.set(key, task);
        useTasksStore.getState().upsert(task);
        setSessions((entries) =>
          entries.map((entry) =>
            sessionKey(entry) === key
              ? {
                  ...entry,
                  alreadyImportedTaskId: task.id,
                  matchedWorkspaceId:
                    task.workspaceId === SCRATCH_WORKSPACE_ID
                      ? null
                      : task.workspaceId,
                }
              : entry,
          ),
        );
      } catch (error) {
        failures.push(`${session.title} · ${errorMessage(error)}`);
      }
    }
    if (completed.size > 0) {
      const refreshed = await Promise.allSettled([
        useWorkspacesStore.getState().load(),
        useTasksStore.getState().load(),
      ]);
      if (refreshed.some(({ status }) => status === "rejected")) {
        failures.push("刷新项目或任务列表失败");
      }
    }
    setPending(new Set());
    setSelected(
      (keys) => new Set([...keys].filter((key) => !completed.has(key))),
    );
    const first = completed.values().next().value;
    if (first && openWhenDone && failures.length === 0) {
      openTask(first.id);
    } else if (first) {
      setResult(`已导入 ${completed.size} 个会话`);
    }
    if (failures.length > 0) setImportError(failures.join("；"));
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <Dialog.Content className="import-sessions">
        <header className="import-sessions-header">
          <div>
            <Dialog.Title>导入历史会话</Dialog.Title>
            <Dialog.Description>
              从本机导入 Antigravity 桌面版、Antigravity CLI、Codex 或 OpenCode
              的对话，在 Braid 中继续。
            </Dialog.Description>
          </div>
          <IconButton label="关闭导入弹窗" onClick={close} disabled={busy}>
            <X size={17} />
          </IconButton>
        </header>
        <div className="import-sessions-filters">
          <fieldset className="import-sessions-providers" aria-label="来源筛选">
            {sourceFilters.map(({ id, name }) => (
              <button
                key={id}
                type="button"
                aria-pressed={sourceFilter === id}
                onClick={() => {
                  setSelected(new Set());
                  setSourceFilter(id);
                }}
                disabled={busy}
              >
                {name}
              </button>
            ))}
          </fieldset>
          <label className="import-sessions-check">
            <input
              type="checkbox"
              checked={currentOnly && Boolean(current)}
              onChange={(event) => {
                setSelected(new Set());
                setCurrentOnly(event.target.checked);
              }}
              disabled={busy || !current}
            />
            仅当前项目
          </label>
          <label className="import-sessions-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索历史会话"
              placeholder="搜索标题或目录"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              disabled={busy}
            />
          </label>
          <IconButton
            label="刷新列表"
            onClick={() => setRevision((value) => value + 1)}
            disabled={loading || busy}
          >
            <RefreshCw size={16} />
          </IconButton>
        </div>

        <div className="import-sessions-list" aria-busy={loading || busy}>
          {loading ? (
            <div className="import-sessions-empty" role="status">
              <LoaderCircle size={16} className="import-sessions-spin" />{" "}
              正在扫描本机会话…
            </div>
          ) : scanError ? (
            <div className="import-sessions-empty" role="alert">
              扫描失败 · {scanError}
            </div>
          ) : visible.length === 0 ? (
            <div className="import-sessions-empty" role="status">
              {sessions.length
                ? "没有符合筛选条件的会话"
                : "未找到可导入的本机会话"}
            </div>
          ) : (
            <ul aria-label="历史会话">
              {visible.map((session) => {
                const key = sessionKey(session);
                const source = resolveSessionSource(session);
                const importedId = session.alreadyImportedTaskId;
                const workspace = workspaces.find(
                  (item) => item.id === session.matchedWorkspaceId,
                );
                const inProgress = pending.has(key) && !importedId;
                return (
                  <li className="import-sessions-row" key={key}>
                    <div className="import-sessions-select">
                      {!importedId && (
                        <input
                          type="checkbox"
                          aria-label={`选择 ${session.title}`}
                          checked={selected.has(key)}
                          disabled={busy}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setSelected((keys) => {
                              const next = new Set(keys);
                              if (checked) next.add(key);
                              else next.delete(key);
                              return next;
                            });
                          }}
                        />
                      )}
                    </div>
                    <div className="import-sessions-details">
                      <div className="import-sessions-name">
                        <span
                          aria-hidden="true"
                          className="import-sessions-dot"
                          data-provider={session.provider}
                          data-source={source}
                        />
                        <span
                          className="import-sessions-title"
                          title={session.title}
                        >
                          {session.title}
                        </span>
                      </div>
                      <div className="import-sessions-meta">
                        <span
                          className="import-sessions-source"
                          data-provider={session.provider}
                          data-source={source}
                        >
                          <span
                            aria-hidden="true"
                            className="import-sessions-source-dot"
                            data-provider={session.provider}
                            data-source={source}
                          />
                          {sourceDisplayName(session)}
                        </span>
                        <span className="import-sessions-project">
                          {workspace?.name ??
                            (!importedId && session.cwd && autoAdd
                              ? "将尝试添加项目"
                              : "自由会话")}
                        </span>
                        {session.cwd && (
                          <span
                            className="import-sessions-path"
                            title={session.cwd}
                          >
                            {session.cwd}
                          </span>
                        )}
                      </div>
                    </div>
                    <span
                      className="import-sessions-time"
                      title={
                        session.updatedAt === null
                          ? undefined
                          : new Date(session.updatedAt).toLocaleString()
                      }
                    >
                      {formatTime(session.updatedAt)}
                    </span>
                    {importedId ? (
                      <Button
                        variant="ghost"
                        onClick={() => openTask(importedId)}
                        disabled={busy}
                      >
                        已导入 · 打开{" "}
                        <ArrowUpRight size={13} aria-hidden="true" />
                      </Button>
                    ) : (
                      <Button
                        disabled={busy}
                        aria-label={`导入 ${session.title}`}
                        onClick={() => void importSessions([session], true)}
                      >
                        {inProgress && (
                          <LoaderCircle
                            size={13}
                            className="import-sessions-spin"
                          />
                        )}
                        {inProgress ? "导入中" : "导入"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {importError && (
          <div className="import-sessions-error" role="alert">
            {importError}
          </div>
        )}
        <footer className="import-sessions-footer">
          <label className="import-sessions-check">
            <input
              type="checkbox"
              checked={autoAdd}
              disabled={busy}
              onChange={(event) => setAutoAdd(event.target.checked)}
            />
            自动添加未注册的项目
          </label>
          <div className="import-sessions-actions">
            <span role="status">
              {result ||
                (!loading && !scanError ? `${visible.length} 个会话` : "")}
            </span>
            <Button
              variant="primary"
              disabled={loading || busy || chosen.length === 0}
              onClick={() => void importSessions(chosen, false)}
            >
              {busy && (
                <LoaderCircle size={14} className="import-sessions-spin" />
              )}
              导入所选{chosen.length > 0 ? `（${chosen.length}）` : ""}
            </Button>
          </div>
        </footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Mounts the native history dialog and registers its command-palette entry. */
export function ImportSessionsDialog() {
  const open = useImportSessions((state) => state.open);
  useEffect(
    () =>
      registerCommand({
        id: "tasks.import-history",
        title: "导入历史会话",
        keywords: [
          "import",
          "history",
          "agy",
          "antigravity",
          "codex",
          "opencode",
        ],
        run: openImportSessions,
      }),
    [],
  );
  return open ? <ImportSessionsContent /> : null;
}
