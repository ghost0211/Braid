import {
  Eraser,
  Plus,
  RefreshCw,
  ServerOff,
  SquareTerminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { EmptyState, IconButton } from "../../components/ui";
import { useSelectedTask } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  attachTerminal,
  clearTerminal,
  detachTerminal,
  focusTerminal,
} from "./runtime";
import { useTerminalStore } from "./store";
import "./terminal.css";

export const SSH_TERMINAL_UNSUPPORTED =
  "SSH 远程工作区暂不支持本地内置终端，请使用本地工作区任务或本机 SSH 客户端";

/** Prevents terminal keystrokes from reaching global app shortcuts. */
function stopGlobalShortcuts(event: globalThis.KeyboardEvent) {
  if (event.target instanceof Element && event.target.closest(".xterm")) {
    event.stopPropagation();
  }
}

/**
 * Multi-tab integrated terminal for the selected task.
 *
 * xterm instances are stored in `runtime.ts`; this component only moves their
 * host elements in and out of the DOM so switching tabs/tasks never kills a
 * shell or drops its scrollback.
 */
export function TerminalPanel() {
  const task = useSelectedTask();
  const taskId = task?.id;
  const sshHostId = useWorkspacesStore(
    (state) =>
      state.workspaces.find((workspace) => workspace.id === task?.workspaceId)
        ?.sshHostId,
  );
  const sshRemote = Boolean(sshHostId);
  const entry = useTerminalStore((state) =>
    taskId ? state.byTask[taskId] : undefined,
  );
  const pending = useTerminalStore((state) =>
    taskId ? Boolean(state.pending[taskId]) : false,
  );
  const addTab = useTerminalStore((state) => state.addTab);
  const selectTab = useTerminalStore((state) => state.selectTab);
  const closeTab = useTerminalStore((state) => state.closeTab);
  const hostRef = useRef<HTMLDivElement | null>(null);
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
        选择一个任务后即可打开终端。
      </div>
    );
  }

  if (sshRemote) {
    return (
      <div className="terminal-panel terminal-panel--placeholder">
        <EmptyState
          icon={<ServerOff size={22} aria-hidden="true" />}
          title={SSH_TERMINAL_UNSUPPORTED}
        >
          <p className="terminal-empty-hint">
            你仍可在本地工作区任务中使用内置终端，或通过本机 SSH
            客户端连接远程主机。
          </p>
        </EmptyState>
      </div>
    );
  }

  if (entry?.error) {
    return (
      <div className="terminal-panel terminal-panel--placeholder" role="alert">
        <EmptyState
          icon={<ServerOff size={22} aria-hidden="true" />}
          title="终端启动失败"
        >
          <p className="terminal-empty-hint">{entry.error}</p>
          <button
            type="button"
            className="ui-button terminal-retry"
            onClick={() => void addTab(taskId)}
            disabled={pending}
          >
            <RefreshCw size={14} aria-hidden="true" />
            重试
          </button>
        </EmptyState>
      </div>
    );
  }

  if (!entry) {
    return (
      <div className="terminal-panel terminal-panel--placeholder" role="status">
        正在启动终端…
      </div>
    );
  }

  if (entry.tabs.length === 0) {
    return (
      <div className="terminal-panel terminal-panel--placeholder">
        <EmptyState
          icon={<SquareTerminal size={22} aria-hidden="true" />}
          title="还没有打开的终端"
        >
          <button
            type="button"
            className="ui-button terminal-retry"
            onClick={() => void addTab(taskId)}
            disabled={pending}
          >
            <Plus size={14} aria-hidden="true" />
            新建终端
          </button>
        </EmptyState>
      </div>
    );
  }

  return (
    <section className="terminal-panel" aria-label="终端">
      <div className="terminal-toolbar">
        <div className="terminal-tabs" role="tablist" aria-label="终端标签">
          {entry.tabs.map((tab) => {
            const active = tab.id === activeId;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className="terminal-tab"
                data-active={active || undefined}
                title={tab.title}
                onClick={() => {
                  selectTab(taskId, tab.id);
                  focusTerminal(tab.id);
                }}
              >
                {tab.title}
              </button>
            );
          })}
        </div>
        <div className="terminal-actions">
          <IconButton
            label="新建终端"
            onClick={() => void addTab(taskId)}
            disabled={pending}
          >
            <Plus size={14} />
          </IconButton>
          <IconButton
            label="清屏"
            onClick={() => {
              if (activeId) clearTerminal(activeId);
            }}
            disabled={!activeId}
          >
            <Eraser size={14} />
          </IconButton>
          <IconButton
            label="关闭当前终端"
            onClick={() => {
              if (activeId) void closeTab(taskId, activeId);
            }}
            disabled={!activeId}
          >
            <X size={14} />
          </IconButton>
        </div>
      </div>
      <div className="terminal-host" ref={setHost} data-terminal-host="" />
    </section>
  );
}
