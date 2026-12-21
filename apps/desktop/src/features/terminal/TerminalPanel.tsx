import {
  Eraser,
  Plus,
  RefreshCw,
  ServerOff,
  SquareTerminal,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { EmptyState, IconButton, toast } from "../../components/ui";
import { useT, zhCN } from "../../i18n";
import { useSelectedTask } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { isTaskActiveForCli, syncTaskFromNativeCli } from "./cli-resume";
import {
  attachTerminal,
  clearTerminal,
  detachTerminal,
  focusTerminal,
} from "./runtime";
import { useTerminalStore } from "./store";
import "./terminal.css";

export const SSH_TERMINAL_UNSUPPORTED = zhCN["terminal.sshUnsupported"];

/** Prevents terminal keystrokes from reaching global app shortcuts. */
function stopGlobalShortcuts(event: globalThis.KeyboardEvent) {
  if (event.target instanceof Element && event.target.closest(".xterm")) {
    event.stopPropagation();
  }
}

function errorText(error: unknown): string {
  return error && typeof error === "object" && "message" in error
    ? String((error as { message?: unknown }).message)
    : String(error);
}

/**
 * Multi-tab integrated terminal for the selected task.
 *
 * xterm instances are stored in `runtime.ts`; this component only moves their
 * host elements in and out of the DOM so switching tabs/tasks never kills a
 * shell or drops its scrollback.
 */
export function TerminalPanel() {
  const t = useT();
  const task = useSelectedTask();
  const taskId = task?.id;
  const sshHostId = useWorkspacesStore(
    (state) =>
      state.workspaces.find((workspace) => workspace.id === task?.workspaceId)
        ?.sshHostId,
  );
  const sshRemote =
    Boolean(sshHostId) || Boolean(task?.provider.startsWith("ssh:"));
  const entry = useTerminalStore((state) =>
    taskId ? state.byTask[taskId] : undefined,
  );
  const cliHandoff = useTerminalStore((state) =>
    taskId ? state.cliHandoffByTask[taskId] : undefined,
  );
  const pending = useTerminalStore((state) =>
    taskId ? Boolean(state.pending[taskId]) : false,
  );
  const addTab = useTerminalStore((state) => state.addTab);
  const selectTab = useTerminalStore((state) => state.selectTab);
  const closeTab = useTerminalStore((state) => state.closeTab);
  const clearCliHandoff = useTerminalStore((state) => state.clearCliHandoff);
  const [syncing, setSyncing] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const activeId = entry?.activeId ?? null;
  const setHost = useCallback((node: HTMLDivElement | null) => {
    hostRef.current?.removeEventListener("keydown", stopGlobalShortcuts);
    hostRef.current = node;
    node?.addEventListener("keydown", stopGlobalShortcuts);
  }, []);

  useEffect(() => {
    if (!taskId || sshRemote) return;
    void useTerminalStore.getState().ensureTask(taskId);
  }, [taskId, sshRemote]);

  useEffect(() => {
    const host = hostRef.current;
    if (!activeId || !host) return;
    attachTerminal(activeId, host);
    return () => detachTerminal(activeId);
  }, [activeId]);

  if (!taskId) {
    return (
      <div className="terminal-panel terminal-panel--placeholder">
        {t("terminal.selectTask")}
      </div>
    );
  }

  if (sshRemote) {
    return (
      <div className="terminal-panel terminal-panel--placeholder">
        <EmptyState
          icon={<ServerOff size={22} aria-hidden="true" />}
          title={t("terminal.sshUnsupported")}
        >
          <p className="terminal-empty-hint">{t("terminal.sshHint")}</p>
        </EmptyState>
      </div>
    );
  }

  if (entry?.error) {
    return (
      <div className="terminal-panel terminal-panel--placeholder" role="alert">
        <EmptyState
          icon={<ServerOff size={22} aria-hidden="true" />}
          title={t("terminal.startFailed")}
        >
          <p className="terminal-empty-hint">{entry.error}</p>
          <button
            type="button"
            className="ui-button terminal-retry"
            onClick={() => void addTab(taskId)}
            disabled={pending}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("common.retry")}
          </button>
        </EmptyState>
      </div>
    );
  }

  if (!entry) {
    return (
      <div className="terminal-panel terminal-panel--placeholder" role="status">
        {t("terminal.starting")}
      </div>
    );
  }

  if (entry.tabs.length === 0) {
    return (
      <div className="terminal-panel terminal-panel--placeholder">
        <EmptyState
          icon={<SquareTerminal size={22} aria-hidden="true" />}
          title={t("terminal.noTabs")}
        >
          <button
            type="button"
            className="ui-button terminal-retry"
            onClick={() => void addTab(taskId)}
            disabled={pending}
          >
            <Plus size={14} aria-hidden="true" />
            {t("terminal.newTab")}
          </button>
        </EmptyState>
      </div>
    );
  }

  const currentTaskId = taskId;
  const panelId = `terminal-tabpanel-${currentTaskId}`;
  const tabs = entry.tabs;
  const taskIsActive = task ? isTaskActiveForCli(task) : false;

  async function handleSyncBack() {
    if (syncing) return;
    setSyncing(true);
    try {
      await syncTaskFromNativeCli(currentTaskId);
    } catch (error) {
      toast(
        t("conversation.header.syncFailed", { error: errorText(error) }),
        "error",
      );
    } finally {
      setSyncing(false);
    }
  }

  function handleTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (tabs.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    selectTab(currentTaskId, nextTab.id);
    tabRefs.current[nextTab.id]?.focus();
  }

  return (
    <section className="terminal-panel" aria-label={t("terminal.panelAria")}>
      <div className="terminal-toolbar">
        <div
          className="terminal-tabs"
          role="tablist"
          aria-label={t("terminal.tabsAria")}
        >
          {tabs.map((tab, index) => {
            const active = tab.id === activeId;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[tab.id] = node;
                }}
                id={`terminal-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={panelId}
                tabIndex={active ? 0 : -1}
                className="terminal-tab"
                data-active={active || undefined}
                title={tab.title}
                onClick={() => {
                  selectTab(taskId, tab.id);
                  focusTerminal(tab.id);
                }}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                {tab.title}
              </button>
            );
          })}
        </div>
        <div className="terminal-actions">
          <IconButton
            label={t("terminal.newTab")}
            onClick={() => void addTab(taskId)}
            disabled={pending}
          >
            <Plus size={14} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t("terminal.clear")}
            onClick={() => {
              if (activeId) clearTerminal(activeId);
            }}
            disabled={!activeId}
          >
            <Eraser size={14} aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t("terminal.closeCurrent")}
            onClick={() => {
              if (activeId) void closeTab(taskId, activeId);
            }}
            disabled={!activeId}
          >
            <X size={14} aria-hidden="true" />
          </IconButton>
        </div>
      </div>
      {cliHandoff && (
        <div className="terminal-cli-banner" role="status">
          <span className="terminal-cli-banner-text">
            {t("cliResume.detachedBanner")}
          </span>
          <div className="terminal-cli-banner-actions">
            {cliHandoff.canSyncBack && (
              <button
                type="button"
                className="terminal-cli-sync-btn"
                disabled={syncing || taskIsActive}
                onClick={() => void handleSyncBack()}
              >
                <RefreshCw
                  size={12}
                  className={syncing ? "spin" : undefined}
                  aria-hidden="true"
                />
                <span>
                  {syncing
                    ? t("conversation.header.syncingSource")
                    : t("cliResume.syncBack")}
                </span>
              </button>
            )}
            <IconButton
              label={t("cliResume.dismissBanner")}
              onClick={() => clearCliHandoff(currentTaskId)}
            >
              <X size={12} aria-hidden="true" />
            </IconButton>
          </div>
        </div>
      )}
      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={activeId ? `terminal-tab-${activeId}` : undefined}
        className="terminal-host"
        ref={setHost}
        data-terminal-host=""
      />
    </section>
  );
}
