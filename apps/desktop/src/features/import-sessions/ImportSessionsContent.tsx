import type { ExternalSessionInfo, Task } from "@braid/protocol-ts";
import { ArrowUpRight, LoaderCircle, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Dialog, IconButton } from "../../components/ui";
import {
  formatDateTime,
  formatRelativeTime,
  type Locale,
  type MessageKey,
  t,
  useI18n,
} from "../../i18n";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { useImportSessions } from "./import-sessions-state";

import "./import-sessions.css";

type SourceFilter =
  | "all"
  | "antigravity-desktop"
  | "antigravity-cli"
  | "codex"
  | "claude"
  | "opencode"
  | "kimi";

const sourceFilters: readonly {
  id: SourceFilter;
  nameKey?: MessageKey;
  name?: string;
  providerId: string | null;
}[] = [
  { id: "all", nameKey: "common.all", providerId: null },
  {
    id: "antigravity-desktop",
    nameKey: "importSessions.source.antigravityDesktop",
    providerId: "agy",
  },
  { id: "antigravity-cli", name: "Antigravity CLI", providerId: "agy" },
  { id: "codex", name: "Codex", providerId: "codex" },
  { id: "claude", name: "Claude Code", providerId: "claude" },
  { id: "kimi", name: "Kimi Code", providerId: "kimi" },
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

function sourceDisplayName(
  session: ExternalSessionInfo,
  locale?: Locale,
): string {
  const source = resolveSessionSource(session);
  switch (source) {
    case "antigravity-desktop":
      return t("importSessions.source.antigravityDesktop", undefined, locale);
    case "antigravity-cli":
      return "Antigravity CLI";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "kimi":
      return "Kimi Code";
    case "opencode":
      return "OpenCode";
    default:
      return session.provider;
  }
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

export default function ImportSessionsContent() {
  const { locale, t: tr } = useI18n();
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
    return [
      session.title,
      session.cwd,
      sourceDisplayName(session, locale),
    ].some((text) => text?.toLocaleLowerCase().includes(needle));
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
        failures.push(tr("importSessions.refreshFailed"));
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
      setResult(tr("importSessions.importedCount", { count: completed.size }));
    }
    if (failures.length > 0)
      setImportError(failures.join(locale === "zh-CN" ? "；" : "; "));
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
            <Dialog.Title>{tr("importSessions.title")}</Dialog.Title>
            <Dialog.Description>{tr("importSessions.desc")}</Dialog.Description>
          </div>
          <IconButton
            label={tr("importSessions.closeAria")}
            onClick={close}
            disabled={busy}
          >
            <X size={17} aria-hidden="true" />
          </IconButton>
        </header>
        <div className="import-sessions-filters">
          <fieldset
            className="import-sessions-providers"
            aria-label={tr("importSessions.sourceFilterAria")}
          >
            {sourceFilters.map(({ id, nameKey, name }) => (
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
                {nameKey ? tr(nameKey) : name}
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
            {tr("importSessions.currentProjectOnly")}
          </label>
          <label className="import-sessions-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              aria-label={tr("importSessions.searchAria")}
              placeholder={tr("importSessions.searchPlaceholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              disabled={busy}
            />
          </label>
          <IconButton
            label={tr("importSessions.refreshAria")}
            onClick={() => setRevision((value) => value + 1)}
            disabled={loading || busy}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </IconButton>
        </div>

        <div className="import-sessions-list" aria-busy={loading || busy}>
          {loading ? (
            <div className="import-sessions-empty" role="status">
              <LoaderCircle
                size={16}
                className="import-sessions-spin"
                aria-hidden="true"
              />{" "}
              {tr("importSessions.scanning")}
            </div>
          ) : scanError ? (
            <div className="import-sessions-empty" role="alert">
              {tr("importSessions.scanFailed", { error: scanError })}
            </div>
          ) : visible.length === 0 ? (
            <div className="import-sessions-empty" role="status">
              {sessions.length
                ? tr("importSessions.emptyFiltered")
                : tr("importSessions.emptyNone")}
            </div>
          ) : (
            <ul aria-label={tr("importSessions.listAria")}>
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
                          aria-label={tr("importSessions.selectAria", {
                            title: session.title,
                          })}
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
                          {sourceDisplayName(session, locale)}
                        </span>
                        <span className="import-sessions-project">
                          {workspace?.name ??
                            (!importedId && session.cwd && autoAdd
                              ? tr("importSessions.willAddProject")
                              : tr("importSessions.freeChat"))}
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
                          : formatDateTime(
                              session.updatedAt,
                              {
                                year: "numeric",
                                month: "2-digit",
                                day: "2-digit",
                                hour: "2-digit",
                                minute: "2-digit",
                              },
                              locale,
                            )
                      }
                    >
                      {formatRelativeTime(
                        session.updatedAt,
                        Date.now(),
                        locale,
                      )}
                    </span>
                    {importedId ? (
                      <Button
                        variant="ghost"
                        onClick={() => openTask(importedId)}
                        disabled={busy}
                      >
                        {tr("importSessions.importedOpen")}{" "}
                        <ArrowUpRight size={13} aria-hidden="true" />
                      </Button>
                    ) : (
                      <Button
                        disabled={busy}
                        aria-label={tr("importSessions.importAria", {
                          title: session.title,
                        })}
                        onClick={() => void importSessions([session], true)}
                      >
                        {inProgress && (
                          <LoaderCircle
                            size={13}
                            className="import-sessions-spin"
                            aria-hidden="true"
                          />
                        )}
                        {inProgress
                          ? tr("importSessions.importing")
                          : tr("importSessions.import")}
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
            {tr("importSessions.autoAddProjects")}
          </label>
          <div className="import-sessions-actions">
            <span role="status">
              {result ||
                (!loading && !scanError
                  ? tr("importSessions.sessionsCount", {
                      count: visible.length,
                    })
                  : "")}
            </span>
            <Button
              variant="primary"
              disabled={loading || busy || chosen.length === 0}
              onClick={() => void importSessions(chosen, false)}
            >
              {busy && (
                <LoaderCircle
                  size={14}
                  className="import-sessions-spin"
                  aria-hidden="true"
                />
              )}
              {chosen.length > 0
                ? tr("importSessions.importSelectedCount", {
                    count: chosen.length,
                  })
                : tr("importSessions.importSelected")}
            </Button>
          </div>
        </footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
