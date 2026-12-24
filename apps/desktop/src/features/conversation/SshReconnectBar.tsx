import type { Task } from "@braid/protocol-ts";
import { LoaderCircle, RefreshCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";

/** Debounce before silently re-probing configured SSH hosts after connectivity wakeups. */
export const SSH_RECONNECT_DEBOUNCE_MS = 3000;
/** A hidden period at least this long is treated as a likely laptop sleep/hang. */
export const SSH_WAKE_THRESHOLD_MS = 60_000;

/** Resolves the SSH host ID for a task from its workspace or remote provider ID. */
export function resolveTaskSshHostId(
  task: Pick<Task, "provider"> | undefined,
  workspaceHostId?: string | null,
): string | null {
  if (!task) return null;
  const fromWorkspace = workspaceHostId?.trim();
  if (fromWorkspace) return fromWorkspace;
  const match = /^ssh:([^:]+):/.exec(task.provider);
  return match?.[1] ?? null;
}

export interface UseSshReconnectMonitorOptions {
  /** Active task ID (resets transient probe state when switching tasks). */
  taskId: string | undefined;
  /** SSH host ID owned by the active task (`null` for local tasks — banner never shows). */
  taskHostId: string | null;
  /** Optional enabled SSH hosts to silently re-probe on `online` / sleep-wake recovery. */
  wakeupHostIds?: readonly string[];
  /** Whether the active remote task's provider is currently in an explicit `"error"` state. */
  providerErrored?: boolean;
}

export interface SshReconnectMonitor {
  /** Whether the disconnected SSH status bar should be shown for this task. */
  visible: boolean;
  /** True while a manual reconnect probe is in flight. */
  reconnecting: boolean;
  /** Immediately re-probes the active task's SSH host (also cancels pending debounce). */
  reconnectNow: () => Promise<void>;
}

function readNavigatorOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Listens for browser `offline`/`online` and long-background `visibilitychange` wakeups and
 * silently re-probes configured SSH hosts with a 3s debounce. Never polls periodically.
 *
 * Visibility rules:
 * - Never shows for local tasks (`taskHostId === null`), even when SSH hosts exist in Settings.
 * - Never shows solely because a session entered normal idle hibernation (`status === "disconnected"`),
 *   since the composer already shows the hibernation notice and auto-resumes on the next message.
 * - Shows for an SSH task only on actual connectivity loss (`offline`, failed reachability probe
 *   for `taskHostId`, or the remote task's provider reporting `"error"`).
 */
export function useSshReconnectMonitor({
  taskId,
  taskHostId,
  wakeupHostIds = [],
  providerErrored = false,
}: UseSshReconnectMonitorOptions): SshReconnectMonitor {
  const wakeupKey = useMemo(() => {
    const ids = new Set<string>();
    if (taskHostId) ids.add(taskHostId);
    for (const id of wakeupHostIds) {
      if (id) ids.add(id);
    }
    return [...ids].join("\u0000");
  }, [taskHostId, wakeupHostIds]);
  const wakeupHosts = useMemo(
    () => (wakeupKey ? wakeupKey.split("\u0000").filter(Boolean) : []),
    [wakeupKey],
  );
  const taskHostIdRef = useRef(taskHostId);
  taskHostIdRef.current = taskHostId;
  const wakeupHostsRef = useRef(wakeupHosts);
  wakeupHostsRef.current = wakeupHosts;

  const [networkOffline, setNetworkOffline] = useState(readNavigatorOffline);
  const [probeFailed, setProbeFailed] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [recovered, setRecovered] = useState(false);
  const prevProviderErroredRef = useRef(providerErrored);
  const hiddenAtRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    void taskId;
    void taskHostId;
    setProbeFailed(false);
    setRecovered(false);
  }, [taskId, taskHostId]);

  useEffect(() => {
    const wasErrored = prevProviderErroredRef.current;
    prevProviderErroredRef.current = providerErrored;
    if (!providerErrored || (!wasErrored && providerErrored)) {
      setRecovered(false);
    }
  }, [providerErrored]);

  const runProbe = useCallback(async (silent: boolean): Promise<boolean> => {
    const currentTaskHost = taskHostIdRef.current;
    const targets = silent
      ? wakeupHostsRef.current
      : currentTaskHost
        ? [currentTaskHost]
        : [];
    if (targets.length === 0) return false;
    if (!silent && mountedRef.current) setReconnecting(true);
    let taskHostReachable: boolean | null = null;
    try {
      for (const hostId of targets) {
        let reachable = false;
        try {
          const result = await api.sshHostReconnect(hostId);
          reachable = result.reachable;
        } catch {
          reachable = false;
        }
        if (hostId === currentTaskHost) {
          taskHostReachable = reachable;
        }
      }
    } finally {
      if (!silent && mountedRef.current) setReconnecting(false);
    }
    if (mountedRef.current && taskHostReachable !== null) {
      setProbeFailed(!taskHostReachable);
      setRecovered(taskHostReachable);
      if (taskHostReachable) {
        setNetworkOffline(false);
      }
    }
    return taskHostReachable ?? true;
  }, []);

  const scheduleProbe = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void runProbe(true);
    }, SSH_RECONNECT_DEBOUNCE_MS);
  }, [runProbe]);

  useEffect(() => {
    if (!wakeupKey) return;
    const onOffline = () => {
      setNetworkOffline(true);
      setRecovered(false);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const onOnline = () => {
      setNetworkOffline(false);
      scheduleProbe();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
        return;
      }
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      if (hiddenAt !== null && Date.now() - hiddenAt >= SSH_WAKE_THRESHOLD_MS) {
        scheduleProbe();
      }
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [wakeupKey, scheduleProbe]);

  const reconnectNow = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    await runProbe(false);
  }, [runProbe]);

  return {
    visible:
      Boolean(taskHostId) &&
      (networkOffline || probeFailed || (providerErrored && !recovered)),
    reconnecting,
    reconnectNow,
  };
}

export interface SshReconnectBarProps {
  reconnecting: boolean;
  onReconnect: () => void;
}

/** Lightweight top-of-conversation bar shown when a remote SSH session dropped. */
export function SshReconnectBar({
  reconnecting,
  onReconnect,
}: SshReconnectBarProps) {
  const tr = useT();
  return (
    <div
      className="ssh-reconnect-bar"
      role="status"
      aria-label={tr("ssh.reconnect.aria")}
      data-testid="ssh-reconnect-bar"
    >
      <WifiOff size={14} aria-hidden="true" />
      <span>{tr("ssh.reconnect.disconnected")}</span>
      <span className="ssh-reconnect-separator" aria-hidden="true">
        ·
      </span>
      <button
        type="button"
        className="ssh-reconnect-action"
        disabled={reconnecting}
        onClick={onReconnect}
      >
        {reconnecting ? (
          <LoaderCircle size={13} className="spin" aria-hidden="true" />
        ) : (
          <RefreshCw size={13} aria-hidden="true" />
        )}
        <span>
          {reconnecting
            ? tr("ssh.reconnect.reconnecting")
            : tr("ssh.reconnect.reconnectNow")}
        </span>
      </button>
    </div>
  );
}
