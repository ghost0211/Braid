import type { Task } from "@braid/protocol-ts";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";

/** Scratch and non-Git tasks have no Git history for per-file rollback. */
export function useNonGitTask(task: Task) {
  const workspace = useWorkspacesStore((s) =>
    s.workspaces.find((ws) => ws.id === task.workspaceId),
  );
  return Boolean(
    (workspace ? !workspace.isGit : isScratchWorkspace(task.workspaceId)) &&
      !task.worktree,
  );
}
