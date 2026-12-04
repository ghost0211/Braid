import type { Task, Workspace } from "@braid/protocol-ts";
import type { SidebarFilters } from "../../stores/ui";

export const pinnedGroupId = "pinned";
const orphanGroupId = "unassigned";

export type TaskGroup = {
  id: string;
  label: string;
  workspace?: Workspace;
  tasks: Task[];
};

/** Returns the exact order shared by sidebar rendering and task navigation. */
export function groupTasks(
  tasks: Task[],
  workspaces: Workspace[],
  filters: SidebarFilters,
): TaskGroup[] {
  const query = filters.query.trim().toLocaleLowerCase();
  const matches = tasks.filter(
    (task) =>
      (filters.showArchived || !task.archived) &&
      (!filters.provider || task.provider === filters.provider) &&
      (!filters.status || task.status === filters.status) &&
      (!query || task.title.toLocaleLowerCase().includes(query)),
  );
  const pinned: TaskGroup = { id: pinnedGroupId, label: "置顶", tasks: [] };
  const unassigned: TaskGroup = {
    id: orphanGroupId,
    label: "其他任务",
    tasks: [],
  };
  const byWorkspace = new Map(
    workspaces.map((workspace) => [
      workspace.id,
      {
        id: workspace.id,
        label: workspace.name,
        workspace,
        tasks: [],
      } satisfies TaskGroup as TaskGroup,
    ]),
  );
  for (const task of matches.sort((a, b) => b.updatedAt - a.updatedAt)) {
    const group = task.pinned
      ? pinned
      : (byWorkspace.get(task.workspaceId) ?? unassigned);
    group.tasks.push(task);
  }
  return [pinned, ...byWorkspace.values(), unassigned].filter(
    (group) => group.tasks.length > 0,
  );
}
