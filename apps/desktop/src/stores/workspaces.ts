import type { Workspace } from "@braid/protocol-ts";
import { ulid } from "ulid";
import { create } from "zustand";
import { api, isMockApi } from "../lib/ipc";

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
    const result = await api.workspaceAdd(path);
    // WP-01's empty mock returns no ID. WP-02 will return a real mock Workspace.
    const workspace: Workspace =
      isMockApi && !result.id
        ? {
            ...result,
            id: `demo-${ulid()}`,
            name:
              path
                .split(/[\\/]+/)
                .filter(Boolean)
                .at(-1) ?? path,
            createdAt: Date.now(),
          }
        : result;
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
