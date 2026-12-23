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

export interface SshReconnectMonitor {
  /** Whether the disconnected SSH status bar should be shown for this task. */
  visible: boolean;
  /** True while a manual reconnect probe is in flight. */
  reconnecting: boolean;
  /** Immediately re-probes configured SSH hosts (also cancels pending debounce). */
  reconnectNow: () => Promise<void>;
}

/**
 * Listens for browser `online` and long-background `visibilitychange` wakeups and
 * silently re-probes configured SSH hosts with a 3s debounce. Never polls periodically.
 */
export function useSshReconnectMonitor(
  taskId: string | undefined,
  hostIds: readonly string[],
  disconnected: boolean,
): SshReconnectMonitor {
  const hostKey = hostIds.join("\u0000");
  const hosts = useMemo(
    () => (hostKey ? hostKey.split("\u0000").filter(Boolean) : []),
    [hostKey],
  );
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const [reconnecting, setReconnecting] = useState(false);
  const [recovered, setRecovered] = useState(false);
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
    setRecovered(false);
  }, [taskId]);

  useEffect(() => {
    if (!disconnected) setRecovered(false);
  }, [disconnected]);

  const runProbe = useCallback(async (silent: boolean): Promise<boolean> => {
    const targets = hostsRef.current;
    if (targets.length === 0) return false;
    if (!silent && mountedRef.current) setReconnecting(true);
    let allReachable = true;
    try {
      for (const hostId of targets) {
        try {
          const result = await api.sshHostReconnect(hostId);
          if (!result.reachable) allReachable = false;
        } catch {
          allReachable = false;
        }
      }
    } finally {
      if (!silent && mountedRef.current) setReconnecting(false);
    }
    if (mountedRef.current) setRecovered(allReachable);
    return allReachable;
  }, []);

  const scheduleProbe = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void runProbe(true);
    }, SSH_RECONNECT_DEBOUNCE_MS);
  }, [runProbe]);

  useEffect(() => {
    if (!hostKey) return;
    const onOnline = () => scheduleProbe();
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
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [hostKey, scheduleProbe]);

  const reconnectNow = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    await runProbe(false);
  }, [runProbe]);

  return {
    visible: Boolean(hostKey) && disconnected && !recovered,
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
