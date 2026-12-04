import type { TaskStatus } from "@braid/protocol-ts";
import { create } from "zustand";
import { toast } from "../components/ui";
import { useTasksStore } from "./tasks";
import { useWorkspacesStore } from "./workspaces";

export type View =
  | "main"
  | "newTask"
  | "board"
  | "review"
  | "settings"
  | "onboarding";
export type RightTab = "changes" | "plan" | "files" | "terminal" | "info";
export type RightPanelPayload = { path?: string; turnId?: string };
export type SidebarFilters = {
  query: string;
  provider: string | null;
  status: TaskStatus | null;
  showArchived: boolean;
};

interface UiState {
  view: View;
  selectedTaskId: string | null;
  recentTaskIds: string[];
  sidebarCollapsed: boolean;
  sidebarMobileOpen: boolean;
  sidebarFilters: SidebarFilters;
  collapsedGroups: string[];
  rightPanelOpen: boolean;
  rightTab: RightTab;
  rightPanelPayload?: RightPanelPayload;
  paletteOpen: boolean;
  selectTask: (id: string) => void;
  setView: (v: View) => void;
  openRightPanel: (tab: RightTab, payload?: RightPanelPayload) => void;
  toggleSidebar: () => void;
  toggleRightPanel: () => void;
  setSidebarFilters: (patch: Partial<SidebarFilters>) => void;
  toggleGroup: (id: string) => void;
  setPaletteOpen: (open: boolean) => void;
}

export const railMediaQuery = "(width < 860px)";
export const drawerMediaQuery = "(width < 1200px)";

/** Navigation and shell state shared by all feature packages. */
export const useUiStore = create<UiState>((set) => ({
  view: "main",
  selectedTaskId: null,
  recentTaskIds: [],
  sidebarCollapsed: false,
  sidebarMobileOpen: false,
  sidebarFilters: {
    query: "",
    provider: null,
    status: null,
    showArchived: false,
  },
  collapsedGroups: [],
  rightPanelOpen: !window.matchMedia?.(drawerMediaQuery).matches,
  rightTab: "changes",
  paletteOpen: false,
  selectTask: (id) => {
    const task = useTasksStore.getState().tasks.find((item) => item.id === id);
    if (task)
      useWorkspacesStore.getState().setActiveWorkspace(task.workspaceId);
    set((state) => ({
      selectedTaskId: id,
      view: "main",
      sidebarMobileOpen: false,
      rightPanelPayload:
        state.selectedTaskId === id ? state.rightPanelPayload : undefined,
      recentTaskIds: [id, ...state.recentTaskIds.filter((item) => item !== id)],
    }));
    if (task?.unread)
      void useTasksStore
        .getState()
        .update(id, { unread: false })
        .catch(() => toast("无法标记任务为已读", "error"));
  },
  setView: (view) => set({ view, sidebarMobileOpen: false }),
  openRightPanel: (tab, payload) =>
    set({
      rightTab: tab,
      rightPanelPayload: payload,
      rightPanelOpen: true,
    }),
  toggleSidebar: () =>
    set((state) =>
      window.matchMedia?.(railMediaQuery).matches
        ? { sidebarMobileOpen: !state.sidebarMobileOpen }
        : { sidebarCollapsed: !state.sidebarCollapsed },
    ),
  toggleRightPanel: () =>
    set((state) => ({ rightPanelOpen: !state.rightPanelOpen })),
  setSidebarFilters: (patch) =>
    set((state) => ({ sidebarFilters: { ...state.sidebarFilters, ...patch } })),
  toggleGroup: (id) =>
    set(({ collapsedGroups }) => ({
      collapsedGroups: collapsedGroups.includes(id)
        ? collapsedGroups.filter((group) => group !== id)
        : [...collapsedGroups, id],
    })),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
}));

/** Current task metadata, including updates received over IPC. */
export function useSelectedTask() {
  const id = useUiStore((state) => state.selectedTaskId);
  return useTasksStore((state) => state.tasks.find((task) => task.id === id));
}
