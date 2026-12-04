import type { Workspace } from "@braid/protocol-ts";
import { create } from "zustand";
import { api } from "../lib/ipc";

interface WorkspacesState {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  load: () => Promise<void>;
  setActiveWorkspace: (id: string) => void;
  add: (path: string) => Promise<Workspace>;
  remove: (id: string) => Promise<void>;
}

/** Workspaces and the workspace used by the next new-task view. */
export const useWorkspacesStore = create<WorkspacesState>((set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  load: async () => {
    const workspaces = await api.workspaceList();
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
    if (get().workspaces.some((workspace) => workspace.id === id))
      set({ activeWorkspaceId: id });
  },
  add: async (path) => {
    const workspace = await api.workspaceAdd(path);
    set(({ workspaces }) => ({
      workspaces: [
        ...workspaces.filter((item) => item.id !== workspace.id),
        workspace,
      ],
      activeWorkspaceId: workspace.id,
    }));
    return workspace;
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
}));
