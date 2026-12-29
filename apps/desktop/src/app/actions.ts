import type { Task } from "@braid/protocol-ts";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "../components/ui";
import { t } from "../i18n";
import { api, isMockApi } from "../lib/ipc";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { isScratchWorkspace, useWorkspacesStore } from "../stores/workspaces";

export function reportError(error: unknown) {
  const message =
    error && typeof error === "object" && "message" in error
      ? error.message
      : error;
  toast(String(message), "error");
}

export function newTask(workspaceId?: string | null) {
  if (workspaceId && !isScratchWorkspace(workspaceId)) {
    useWorkspacesStore.getState().setActiveWorkspace(workspaceId);
    useUiStore.getState().openNewTask(workspaceId);
    return;
  }
  useUiStore.getState().openNewTask(null);
}

export function selectWorkspace(id: string) {
  useWorkspacesStore.getState().setActiveWorkspace(id);
  const ui = useUiStore.getState();
  const tasks = useTasksStore
    .getState()
    .tasks.filter((task) => task.workspaceId === id && !task.archived);
  const task =
    tasks.find((item) => item.id === ui.selectedTaskId) ??
    tasks.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (task) ui.selectTask(task.id);
  else newTask(id);
}

/** Prompts for one or more folders using the host's native picker or web prompt. */
export async function addWorkspace() {
  const picked = isMockApi
    ? window.prompt(t("actions.promptWorkspacePath"))
    : await invoke<string | string[] | null>("plugin:dialog|open", {
        options: {
          directory: true,
          multiple: true,
          title: t("actions.addWorkspaceTitle"),
        },
      });
  const rawPaths = Array.isArray(picked)
    ? picked
    : typeof picked === "string"
      ? isMockApi
        ? picked.split(/[\r\n,，]+/)
        : [picked]
      : [];
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const item of rawPaths) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.replace(/\\/g, "/").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniquePaths.push(trimmed);
  }
  if (uniquePaths.length === 0) return;

  const addedIds: string[] = [];
  for (const dirPath of uniquePaths) {
    try {
      const workspace = await useWorkspacesStore.getState().add(dirPath);
      addedIds.push(workspace.id);
    } catch (err) {
      reportError(err);
    }
  }
  if (addedIds.length > 0) {
    selectWorkspace(addedIds[0]);
    if (addedIds.length > 1) {
      toast(t("actions.addedMultipleWorkspaces", { count: addedIds.length }));
    }
  }
}

/** Opens the task's workspace through the frozen IPC command. */
export async function openInEditor(task: Task) {
  if (isScratchWorkspace(task.workspaceId)) return;
  await api.workspaceOpenExternal(task.workspaceId, "editor");
}

export {
  type OpenBotTaskOptions,
  openBotWorkspace as openBots,
  openCreateBot,
  openTaskFromBotRun as openBotTask,
  returnToOriginBotRun as returnToBotRun,
  stopAllBotsWithFeedback as stopAllBots,
} from "../features/bot-shell/navigation";
