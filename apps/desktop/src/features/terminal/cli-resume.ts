import type { Task, TaskCliResumeInfo, Workspace } from "@braid/protocol-ts";
import { toast } from "../../components/ui";
import { t } from "../../i18n";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";
import { useTerminalStore } from "./store";
import "./terminal.css";

const SUPPORTED_CLI_KINDS = new Set([
  "codex",
  "claude",
  "opencode",
  "pi",
  "kimi",
  "agy",
]);

const SYNC_BACK_LOCAL_PROVIDERS = new Set([
  "agy",
  "codex",
  "claude",
  "opencode",
  "kimi",
]);

function errorText(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    const message = (error as { message: string }).message.trim();
    if (message) return message;
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return String(error);
}

function baseCliKind(providerId: string): string {
  if (providerId.startsWith("ssh:")) {
    const rest = providerId.slice(4);
    const sep = rest.indexOf(":");
    return sep >= 0 ? rest.slice(sep + 1) : "";
  }
  return providerId;
}

function shortAgentLabel(providerId: string): string {
  const kind = baseCliKind(providerId);
  switch (kind) {
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    case "kimi":
      return "Kimi";
    case "agy":
      return "agy";
    default:
      return kind || providerId;
  }
}

export function isTaskActiveForCli(task: Task): boolean {
  return (
    task.status === "starting" ||
    task.status === "running" ||
    task.status === "awaitingApproval"
  );
}

export function extractDisplaySessionId(
  task: Task,
  info?: TaskCliResumeInfo | null,
): string | null {
  const fromInfo = info?.providerSessionId?.trim();
  if (fromInfo) return fromInfo;
  const raw = task.providerSessionId?.trim();
  if (!raw) return null;
  if (baseCliKind(task.provider) === "agy" && raw.startsWith("desktop:")) {
    const stripped = raw.slice("desktop:".length).trim();
    return stripped || null;
  }
  return raw;
}

export interface CliResumeMenuState {
  effectiveSessionId: string | null;
  canBuiltinTerminal: boolean;
  canExternalTerminal: boolean;
  canCopyCommand: boolean;
  canCopySessionId: boolean;
}

/**
 * Computes menu enablement synchronously from task metadata and refines it once
 * `taskCliResumeInfo` resolves.
 */
export function getCliResumeMenuState(
  task: Task,
  workspace: Workspace | undefined,
  info: TaskCliResumeInfo | null,
): CliResumeMenuState {
  const isRemote =
    info?.isRemote ??
    (Boolean(workspace?.sshHostId) || task.provider.startsWith("ssh:"));
  const isScratch = isScratchWorkspace(task.workspaceId);
  const isActive = isTaskActiveForCli(task);
  const effectiveSessionId = extractDisplaySessionId(task, info);
  const hasSessionId = Boolean(effectiveSessionId);
  const likelySupported =
    !task.archived &&
    hasSessionId &&
    SUPPORTED_CLI_KINDS.has(baseCliKind(task.provider));
  const supported = info ? info.supported : likelySupported;

  return {
    effectiveSessionId,
    canBuiltinTerminal: supported && !isActive && !isRemote && !isScratch,
    canExternalTerminal: supported && !isActive,
    canCopyCommand: supported,
    canCopySessionId: hasSessionId,
  };
}

/** Queries native CLI resume info safely for menu enablement without throwing on mock gaps. */
export async function fetchCliResumeInfo(
  taskId: string,
): Promise<TaskCliResumeInfo | null> {
  if (typeof api.taskCliResumeInfo !== "function") return null;
  try {
    return await api.taskCliResumeInfo(taskId);
  } catch {
    return null;
  }
}

/**
 * Mutual-exclusion flow for "Continue in built-in terminal":
 * 1. Detaches Braid's live session handle via `taskDetachForCli` (rejects active tasks).
 * 2. Selects the task, opens a new terminal tab writing the escaped native resume command,
 *    and expands the right panel to the Terminal tab.
 */
export async function continueInBuiltinTerminal(task: Task): Promise<boolean> {
  try {
    const info = await api.taskDetachForCli(task.id);
    if (!info.supported || !info.commandLine) {
      toast(info.unsupportedReason ?? t("cliResume.unsupported"), "error");
      return false;
    }

    const ui = useUiStore.getState();
    if (ui.selectedTaskId !== task.id) {
      ui.selectTask(task.id);
    }

    const title = t("cliResume.tabTitle", {
      agent: shortAgentLabel(task.provider),
    });
    const launchPromise = useTerminalStore
      .getState()
      .launchCommandTab(task.id, title, info.commandLine, {
        canSyncBack: info.canSyncBack,
      });
    useUiStore.getState().openRightPanel("terminal");

    const terminalId = await launchPromise;
    if (!terminalId) return false;

    toast(t("cliResume.launchedBuiltin"), "info");
    return true;
  } catch (error) {
    toast(t("cliResume.failed", { error: errorText(error) }), "error");
    return false;
  }
}

/**
 * Mutual-exclusion flow for "Continue in system terminal":
 * calls `taskOpenInExternalTerminal` (which detaches first on the backend) and records
 * lightweight CLI handoff state so the sync-back shortcut becomes available.
 */
export async function continueInExternalTerminal(
  task: Task,
  workspace?: Workspace,
  cachedInfo?: TaskCliResumeInfo | null,
): Promise<boolean> {
  try {
    await api.taskOpenInExternalTerminal(task.id);
    const isRemote =
      cachedInfo?.isRemote ??
      (Boolean(workspace?.sshHostId) || task.provider.startsWith("ssh:"));
    const canSyncBack =
      cachedInfo?.canSyncBack ??
      (!isRemote &&
        Boolean(task.providerSessionId) &&
        SYNC_BACK_LOCAL_PROVIDERS.has(task.provider));
    useTerminalStore.getState().markCliHandoff(task.id, {
      canSyncBack,
      commandLine: cachedInfo?.commandLine ?? null,
      target: "external",
    });
    toast(t("cliResume.launchedExternal"), "info");
    return true;
  } catch (error) {
    toast(
      t("cliResume.openExternalFailed", { error: errorText(error) }),
      "error",
    );
    return false;
  }
}

/** Queries and copies the escaped single-line native CLI resume command to the clipboard. */
export async function copyCliResumeCommand(task: Task): Promise<boolean> {
  try {
    const info = await api.taskCliResumeInfo(task.id);
    if (!info.supported || !info.commandLine) {
      toast(info.unsupportedReason ?? t("cliResume.unsupported"), "error");
      return false;
    }
    if (!navigator.clipboard?.writeText) {
      toast(t("cliResume.copyFailed"), "error");
      return false;
    }
    await navigator.clipboard.writeText(info.commandLine);
    toast(t("cliResume.copiedCommand"));
    return true;
  } catch (error) {
    toast(t("cliResume.failed", { error: errorText(error) }), "error");
    return false;
  }
}

/** Copies the task's native provider session ID to the clipboard. */
export async function copyProviderSessionId(
  task: Task,
  cachedInfo?: TaskCliResumeInfo | null,
): Promise<boolean> {
  const sessionId = extractDisplaySessionId(task, cachedInfo);
  if (!sessionId) {
    toast(t("cliResume.noSessionId"), "error");
    return false;
  }
  if (!navigator.clipboard?.writeText) {
    toast(t("cliResume.copyFailed"), "error");
    return false;
  }
  try {
    await navigator.clipboard.writeText(sessionId);
    toast(t("cliResume.copiedSessionId"));
    return true;
  } catch {
    toast(t("cliResume.copyFailed"), "error");
    return false;
  }
}

/** Syncs turns recorded in the native CLI back into Braid using `api.taskSyncExternal`. */
export async function syncTaskFromNativeCli(
  taskId: string,
): Promise<{ task: Task; changed: boolean }> {
  const prev = useTasksStore
    .getState()
    .tasks.find((item) => item.id === taskId);
  const updated = await api.taskSyncExternal(taskId);
  useTasksStore.getState().upsert(updated);
  const changed = prev
    ? updated.lastEventSeq !== prev.lastEventSeq ||
      updated.updatedAt !== prev.updatedAt
    : false;
  if (changed) {
    void useTranscriptStore.getState().resetTask(taskId);
  }
  toast(
    changed
      ? t("conversation.header.syncedNew")
      : t("conversation.header.alreadySynced"),
  );
  return { task: updated, changed };
}
