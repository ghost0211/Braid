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

/** Prompts for a folder using the current host's native picker or web prompt. */
export async function addWorkspace() {
  const path = isMockApi
    ? window.prompt(t("actions.promptWorkspacePath"))
    : await invoke<string | null>("plugin:dialog|open", {
        options: {
          directory: true,
          multiple: false,
          title: t("actions.addWorkspaceTitle"),
        },
      });
  if (!path?.trim()) return;
  const workspace = await useWorkspacesStore.getState().add(path.trim());
  selectWorkspace(workspace.id);
}

/** Opens the task's workspace through the frozen IPC command. */
export async function openInEditor(task: Task) {
  if (isScratchWorkspace(task.workspaceId)) return;
  await api.workspaceOpenExternal(task.workspaceId, "editor");
}
