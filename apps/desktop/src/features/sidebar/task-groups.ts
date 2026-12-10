import type { Task, Workspace } from "@braid/protocol-ts";
import { type Locale, t } from "../../i18n";
import type { SidebarFilters } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";

export const pinnedGroupId = "pinned";
export const scratchGroupId = "scratch";
const orphanGroupId = "unassigned";

export type TaskGroupKind = "pinned" | "scratch" | "workspace" | "other";

export type TaskGroup = {
  id: string;
  label: string;
  kind: TaskGroupKind;
  workspace?: Workspace;
  tasks: Task[];
};

/** Returns the exact order shared by sidebar rendering and task navigation. */
export function groupTasks(
  tasks: Task[],
  workspaces: Workspace[],
  filters: SidebarFilters,
  locale?: Locale,
): TaskGroup[] {
  const query = filters.query.trim().toLocaleLowerCase();
  const matches = tasks.filter(
    (task) =>
      (filters.showArchived || !task.archived) &&
      (!filters.provider || task.provider === filters.provider) &&
      (!filters.status || task.status === filters.status) &&
      (!query || task.title.toLocaleLowerCase().includes(query)),
  );

  const pinned: TaskGroup = {
    id: pinnedGroupId,
    label: t("sidebar.pinned", undefined, locale),
    kind: "pinned",
    tasks: [],
  };
  const scratch: TaskGroup = {
    id: scratchGroupId,
    label: t("sidebar.scratchLabel", undefined, locale),
    kind: "scratch",
    tasks: [],
  };
  const unassigned: TaskGroup = {
    id: orphanGroupId,
    label: t("sidebar.otherTasksLabel", undefined, locale),
    kind: "other",
    tasks: [],
  };
  const workspaceById = new Map(
    workspaces.map((workspace) => [workspace.id, workspace]),
  );
  const visibleWorkspaces = [...workspaces]
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        Number(a.archived) - Number(b.archived),
    )
    .filter((workspace) => filters.showArchived || !workspace.archived);
  const byWorkspace = new Map<string, TaskGroup>(
    visibleWorkspaces.map((workspace) => [
      workspace.id,
      {
        id: workspace.id,
        label: workspace.name,
        kind: "workspace",
        workspace,
        tasks: [],
      },
    ]),
  );

  for (const task of [...matches].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (task.pinned) {
      pinned.tasks.push(task);
    } else if (isScratchWorkspace(task.workspaceId)) {
      scratch.tasks.push(task);
    } else {
      const workspace = workspaceById.get(task.workspaceId);
      if (workspace?.archived && !filters.showArchived) continue;
      const group = byWorkspace.get(task.workspaceId) ?? unassigned;
      group.tasks.push(task);
    }
  }

  return [
    ...(pinned.tasks.length > 0 ? [pinned] : []),
    ...byWorkspace.values(),
    ...(unassigned.tasks.length > 0 ? [unassigned] : []),
    ...(scratch.tasks.length > 0 ? [scratch] : []),
  ];
}
