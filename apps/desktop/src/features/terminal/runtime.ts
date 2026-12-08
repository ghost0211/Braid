import { api } from "../../lib/ipc";
import { createXterm, type XtermHandle } from "./xterm";

interface RuntimeSession {
  id: string;
  taskId: string;
  handle: XtermHandle;
  host?: HTMLElement;
  observer?: ResizeObserver;
  fitTimer?: number;
}

const sessions = new Map<string, RuntimeSession>();

function report(error: unknown) {
  console.error("Terminal IPC failed", error);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "not_found"
  );
}

/**
 * Opens a real shell through the IPC layer. The xterm instance is created first
 * so the very first output chunk (prompt/banner) is never dropped.
 */
export async function openTerminal(taskId: string): Promise<string> {
  let terminalId: string | undefined;
  const handle = createXterm({
    onData: (data) => {
      if (terminalId) {
        void api.terminalWrite(terminalId, data).catch(report);
      }
    },
    onResize: (cols, rows) => {
      if (terminalId) {
        void api.terminalResize(terminalId, cols, rows).catch(report);
      }
    },
  });

  try {
    terminalId = await api.terminalOpen(taskId, 80, 24, (output) => {
      handle.write(output);
    });
  } catch (error) {
    handle.dispose();
    throw error;
  }

  sessions.set(terminalId, { id: terminalId, taskId, handle });
  return terminalId;
}

function scheduleFit(session: RuntimeSession) {
  if (session.fitTimer !== undefined) window.clearTimeout(session.fitTimer);
  session.fitTimer = window.setTimeout(() => {
    session.fitTimer = undefined;
    if (!session.host?.isConnected) return;
    session.handle.fit();
  }, 0);
}

/** Moves an existing xterm element into `host` without recreating the shell. */
export function attachTerminal(
  terminalId: string,
  host: HTMLElement,
  focus = true,
): void {
  const session = sessions.get(terminalId);
  if (!session) return;

  session.host = host;
  session.handle.applyTheme();
  host.replaceChildren(session.handle.element);
  session.handle.fit();
  if (focus) session.handle.focus();
  scheduleFit(session);

  if (typeof ResizeObserver !== "undefined") {
    session.observer?.disconnect();
    session.observer = new ResizeObserver(() => scheduleFit(session));
    session.observer.observe(host);
  }
}

/** Detaches the element while keeping the shell process and scrollback alive. */
export function detachTerminal(terminalId: string): void {
  const session = sessions.get(terminalId);
  if (!session) return;
  session.observer?.disconnect();
  session.observer = undefined;
  if (session.fitTimer !== undefined) {
    window.clearTimeout(session.fitTimer);
    session.fitTimer = undefined;
  }
  session.handle.element.remove();
  session.host = undefined;
}

/** Clears the local scrollback of the active terminal. */
export function clearTerminal(terminalId: string): void {
  const session = sessions.get(terminalId);
  if (!session) return;
  session.handle.clear();
  session.handle.focus();
}

export function focusTerminal(terminalId: string): void {
  sessions.get(terminalId)?.handle.focus();
}

/** Disposes the xterm instance and asks the backend to terminate the shell. */
export async function disposeTerminal(terminalId: string): Promise<void> {
  const session = sessions.get(terminalId);
  if (!session) return;
  detachTerminal(terminalId);
  sessions.delete(terminalId);
  session.handle.dispose();
  try {
    await api.terminalClose(terminalId);
  } catch (error) {
    if (!isNotFound(error)) report(error);
  }
}

/** Test/diagnostics helper: drops all local xterm instances without IPC. */
export function resetTerminalRuntime(): void {
  for (const id of [...sessions.keys()]) {
    detachTerminal(id);
    sessions.get(id)?.handle.dispose();
    sessions.delete(id);
  }
}

export function hasTerminalSession(terminalId: string): boolean {
  return sessions.has(terminalId);
}
