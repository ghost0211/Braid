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

const GIT_REFRESH_COOLDOWN_MS = 10_000;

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
  refreshGit: (
    id: string,
    options?: { force?: boolean },
  ) => Promise<Workspace | null>;
  remove: (id: string) => Promise<void>;
}

/** Workspaces and the workspace used by the next new-task view. */
export const useWorkspacesStore = create<WorkspacesState>((set, get) => {
  const refreshInFlight = new Map<string, Promise<Workspace | null>>();
  const lastGitRefreshAt = new Map<string, number>();

  const register = (workspace: Workspace) => {
    lastGitRefreshAt.delete(workspace.id);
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
      lastGitRefreshAt.clear();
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
    refreshGit: async (id, options) => {
      if (isScratchWorkspace(id)) return null;
      const existing = refreshInFlight.get(id);
      if (existing) return existing;

      const now = Date.now();
      const last = lastGitRefreshAt.get(id);
      if (
        !options?.force &&
        last !== undefined &&
        now - last < GIT_REFRESH_COOLDOWN_MS
      ) {
        return get().workspaces.find((ws) => ws.id === id) ?? null;
      }

      const task = (async (): Promise<Workspace | null> => {
        try {
          const updated = await api.workspaceRefreshGit(id);
          lastGitRefreshAt.set(id, Date.now());
          set(({ workspaces }) => {
            const prev = workspaces.find((ws) => ws.id === updated.id);
            if (!prev) return {};
            if (prev.isGit === updated.isGit && prev.path === updated.path) {
              return {};
            }
            return {
              workspaces: sortWorkspaces(
                workspaces.map((ws) => (ws.id === updated.id ? updated : ws)),
              ),
            };
          });
          return updated;
        } catch {
          lastGitRefreshAt.set(id, Date.now());
          return null;
        } finally {
          refreshInFlight.delete(id);
        }
      })();
      refreshInFlight.set(id, task);
      return task;
    },
    remove: async (id) => {
      lastGitRefreshAt.delete(id);
      refreshInFlight.delete(id);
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
