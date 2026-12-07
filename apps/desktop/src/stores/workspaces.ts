import type { Workspace, WorkspacePatch } from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";

/** Built-in hidden workspace ID used for project-free free-chat sessions. */
export const SCRATCH_WORKSPACE_ID = "__scratch__";

/** Returns whether a workspace ID represents a project-free scratch session. */
export function isScratchWorkspace(workspaceId?: string | null): boolean {
  const trimmed = workspaceId?.trim() ?? "";
  return trimmed.length === 0 || trimmed === SCRATCH_WORKSPACE_ID;
}

function sortWorkspaces(list: Workspace[]): Workspace[] {
  return [...list].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
}

interface WorkspacesState {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  load: () => Promise<void>;
  setActiveWorkspace: (id: string | null) => void;
  add: (path: string) => Promise<Workspace>;
  addRemote: (
    hostId: string,
    path: string,
    name?: string,
  ) => Promise<Workspace>;
  update: (id: string, patch: WorkspacePatch) => Promise<Workspace>;
  remove: (id: string) => Promise<void>;
}

/** Workspaces and the workspace used by the next new-task view. */
export const useWorkspacesStore = create<WorkspacesState>((set, get) => {
  const register = (workspace: Workspace) => {
    set(({ workspaces }) => ({
      workspaces: sortWorkspaces([
        ...workspaces.filter((item) => item.id !== workspace.id),
        workspace,
      ]),
      activeWorkspaceId: workspace.id,
    }));
    return workspace;
  };
  return {
    workspaces: [],
    activeWorkspaceId: null,
    load: async () => {
      const workspaces = sortWorkspaces(await api.workspaceList());
      set(({ activeWorkspaceId }) => ({
        workspaces,
        activeWorkspaceId: workspaces.some(
          (workspace) => workspace.id === activeWorkspaceId,
        )
          ? activeWorkspaceId
          : (workspaces[0]?.id ?? null),
      }));
    },
    setActiveWorkspace: (id) => {
      if (id === null) {
        set({ activeWorkspaceId: null });
        return;
      }
      if (get().workspaces.some((workspace) => workspace.id === id))
        set({ activeWorkspaceId: id });
    },
    add: async (path) => register(await api.workspaceAdd(path)),
    addRemote: async (hostId, path, name) =>
      register(await api.workspaceAddRemote(hostId, path, name)),
    update: async (id, patch) => {
      const updated = await api.workspaceUpdate(id, patch);
      set(({ workspaces }) => ({
        workspaces: sortWorkspaces(
          workspaces.map((workspace) =>
            workspace.id === updated.id ? updated : workspace,
          ),
        ),
      }));
      return updated;
    },
    remove: async (id) => {
      await api.workspaceRemove(id);
      set(({ workspaces, activeWorkspaceId }) => {
        const remaining = workspaces.filter((workspace) => workspace.id !== id);
        return {
          workspaces: remaining,
          activeWorkspaceId:
            activeWorkspaceId === id
              ? (remaining[0]?.id ?? null)
              : activeWorkspaceId,
        };
      });
    },
  };
});
