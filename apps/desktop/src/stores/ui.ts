import type {
  ApprovalPolicy,
  Effort,
  ScheduledTask,
  ScheduleNotifyMode,
  ScheduleRepeatKind,
  TaskStatus,
} from "@braid/protocol-ts";
import { create } from "zustand";
import {
  DRAWER_MEDIA_QUERY,
  isNarrowViewport,
  isSidebarAutoCollapsedForRightPanel,
  isWideView,
  NARROW_SIDEBAR_BREAKPOINT,
  RAIL_MEDIA_QUERY,
  WIDE_VIEW_SIDEBAR_COLLAPSE_BREAKPOINT,
} from "../app/breakpoints";
import { toast } from "../components/ui";
import { t } from "../i18n";
import { loadLayoutPrefs, saveLayoutPrefs } from "./layout-prefs";
import { useTasksStore } from "./tasks";
import { isScratchWorkspace, useWorkspacesStore } from "./workspaces";

export type View =
  | "main"
  | "newTask"
  | "bots"
  | "board"
  | "compare"
  | "workflows"
  | "schedules"
  | "usage"
  | "review"
  | "settings"
  | "onboarding";

export type BotWorkspaceTab = "chat" | "runs" | "memory" | "settings";

/** Context remembered when jumping from a Bot Run into a linked Braid Task. */
export interface BotReturnContext {
  botId: string;
  botName: string;
  runId: string;
  runGoalPreview?: string;
  taskId: string;
  tab?: BotWorkspaceTab;
}

/** Non-fatal notice shown when a Bot Run's linked original Task was deleted or cannot be loaded. */
export interface BotMissingTaskNotice {
  taskId: string;
  botId: string;
  runId: string | null;
  reason: string;
}

/** Optional prefill payload when jumping into CompareLauncher from NewTaskView. */
export interface CompareDraftPrefill {
  workspaceId: string | null;
  prompt: string;
}

/** Optional prefill or edit payload for the global ScheduleFormDialog. */
export interface ScheduleDialogInitial {
  scheduleId?: string | null;
  title?: string;
  prompt?: string;
  workspaceId?: string | null;
  repeatKind?: ScheduleRepeatKind;
  timeOfDay?: string;
  daysOfWeek?: number[];
  intervalMinutes?: number | null;
  runAt?: number | null;
  enabled?: boolean;
  notifyMode?: ScheduleNotifyMode;
  newChatEachRun?: boolean;
  provider?: string | null;
  model?: string | null;
  effort?: Effort | null;
  approvalPolicy?: ApprovalPolicy;
}
export type RightTab =
  | "changes"
  | "artifacts"
  | "plan"
  | "files"
  | "preview"
  | "terminal"
  | "info";
export type RightPanelPayload = {
  path?: string;
  turnId?: string;
  url?: string;
};
export type SettingsSection =
  | "general"
  | "appearance"
  | "providers"
  | "shortcuts"
  | "remote"
  | "advanced";
export type SidebarFilters = {
  query: string;
  provider: string | null;
  status: TaskStatus | null;
  showArchived: boolean;
};

/** Navigation entry captured for Back / Forward titlebar history. */
export type NavSnapshot = {
  view: View;
  selectedTaskId: string | null;
  newTaskWorkspaceId: string | null;
  selectedBotId?: string | null;
  selectedBotRunId?: string | null;
};

const MAX_NAV_HISTORY = 50;

function sameSnapshot(a: NavSnapshot, b: NavSnapshot): boolean {
  if (a.view !== b.view) return false;
  if (a.view === "main" || a.view === "review") {
    return a.selectedTaskId === b.selectedTaskId;
  }
  if (a.view === "newTask") {
    return a.newTaskWorkspaceId === b.newTaskWorkspaceId;
  }
  if (a.view === "bots") {
    return (
      (a.selectedBotId ?? null) === (b.selectedBotId ?? null) &&
      (a.selectedBotRunId ?? null) === (b.selectedBotRunId ?? null)
    );
  }
  return true;
}

function isSnapshotValid(
  entry: NavSnapshot,
  validTaskIds: ReadonlySet<string>,
): boolean {
  if (
    (entry.view === "main" || entry.view === "review") &&
    entry.selectedTaskId !== null
  ) {
    return validTaskIds.has(entry.selectedTaskId);
  }
  return true;
}

function sanitizeSnapshot(
  entry: NavSnapshot,
  validTaskIds: ReadonlySet<string>,
): NavSnapshot {
  if (entry.selectedTaskId && !validTaskIds.has(entry.selectedTaskId)) {
    return { ...entry, selectedTaskId: null };
  }
  return entry;
}

function pushNavSnapshot(
  state: Pick<
    UiState,
    | "view"
    | "selectedTaskId"
    | "newTaskWorkspaceId"
    | "selectedBotId"
    | "selectedBotRunId"
    | "navHistory"
    | "navIndex"
  >,
  next: NavSnapshot,
): Pick<UiState, "navHistory" | "navIndex" | "canGoBack" | "canGoForward"> {
  let base: NavSnapshot[];
  if (state.navHistory.length === 0 || state.navIndex < 0) {
    const isInitialPlaceholder =
      state.view === "main" && state.selectedTaskId === null;
    base = isInitialPlaceholder
      ? []
      : [
          {
            view: state.view,
            selectedTaskId: state.selectedTaskId,
            newTaskWorkspaceId: state.newTaskWorkspaceId,
            ...(state.view === "bots"
              ? {
                  selectedBotId: state.selectedBotId,
                  selectedBotRunId: state.selectedBotRunId,
                }
              : {}),
          },
        ];
  } else {
    base = state.navHistory.slice(0, state.navIndex + 1);
  }

  const last = base[base.length - 1];
  if (last && sameSnapshot(last, next)) {
    const idx = base.length - 1;
    return {
      navHistory: base,
      navIndex: idx,
      canGoBack: idx > 0,
      canGoForward: false,
    };
  }

  const combined = [...base, next];
  const trimmed =
    combined.length > MAX_NAV_HISTORY
      ? combined.slice(combined.length - MAX_NAV_HISTORY)
      : combined;
  const idx = trimmed.length - 1;
  return {
    navHistory: trimmed,
    navIndex: idx,
    canGoBack: idx > 0,
    canGoForward: false,
  };
}

function pruneNavEntries(
  history: readonly NavSnapshot[],
  currentIndex: number,
  validTaskIds: ReadonlySet<string>,
): Pick<UiState, "navHistory" | "navIndex" | "canGoBack" | "canGoForward"> {
  const kept: NavSnapshot[] = [];
  let nextIndex = -1;

  for (let i = 0; i < history.length; i += 1) {
    const raw = history[i];
    if (!isSnapshotValid(raw, validTaskIds)) continue;
    const entry = sanitizeSnapshot(raw, validTaskIds);
    const prev = kept[kept.length - 1];
    if (!prev || !sameSnapshot(prev, entry)) {
      kept.push(entry);
    }
    if (i <= currentIndex) {
      nextIndex = kept.length - 1;
    }
  }

  if (kept.length > 0 && nextIndex < 0) {
    nextIndex = 0;
  }

  return {
    navHistory: kept,
    navIndex: nextIndex,
    canGoBack: nextIndex > 0,
    canGoForward: nextIndex >= 0 && nextIndex < kept.length - 1,
  };
}

export type ApprovalInboxAnchor = "rail" | "titlebar";

interface UiState {
  view: View;
  selectedTaskId: string | null;
  pendingScrollTarget: { taskId: string; seq: number; nonce: number } | null;
  newTaskWorkspaceId: string | null;
  settingsCategory: SettingsSection;
  settingsOpenNonce: number;
  recentTaskIds: string[];
  navHistory: NavSnapshot[];
  navIndex: number;
  canGoBack: boolean;
  canGoForward: boolean;
  sidebarCollapsed: boolean;
  sidebarMobileOpen: boolean;
  /** Temporary manual expand override while on a wide view (usage/board/compare) below the wide-view breakpoint. */
  wideViewSidebarExpanded: boolean;
  /** Anchor controlling whether the ApprovalInbox popover opens from the left icon rail or top-right titlebar pill. */
  approvalInboxAnchor: ApprovalInboxAnchor;
  sidebarFilters: SidebarFilters;
  collapsedGroups: string[];
  rightPanelOpen: boolean;
  rightTab: RightTab;
  rightPanelPayload?: RightPanelPayload;
  paletteOpen: boolean;
  selectedComparisonId: string | null;
  compareDraftPrefill: CompareDraftPrefill | null;
  selectedWorkflowId: string | null;
  selectedScheduleId: string | null;
  scheduleDialogOpen: boolean;
  scheduleDialogInitial: ScheduleDialogInitial | null;
  selectedBotId: string | null;
  selectedBotRunId: string | null;
  selectedBotTab: BotWorkspaceTab;
  botEditorDialogOpen: boolean;
  botEditorInitialTemplate: "handoffInspector" | null;
  botReturnContext: BotReturnContext | null;
  missingBotTaskNotice: BotMissingTaskNotice | null;
  selectTask: (id: string) => void;
  selectTaskAtSeq: (taskId: string, seq: number) => void;
  clearPendingScrollTarget: (nonce?: number) => void;
  setView: (v: View) => void;
  openBots: (
    botId?: string | null,
    runId?: string | null,
    tab?: BotWorkspaceTab,
  ) => void;
  selectBot: (botId: string | null, runId?: string | null) => void;
  selectBotRun: (runId: string | null) => void;
  setSelectedBotTab: (tab: BotWorkspaceTab) => void;
  openCreateBotDialog: (template?: "handoffInspector" | null) => void;
  closeCreateBotDialog: () => void;
  setBotReturnContext: (context: BotReturnContext | null) => void;
  clearBotReturnContext: () => void;
  setMissingBotTaskNotice: (notice: BotMissingTaskNotice | null) => void;
  returnToBotRun: () => void;
  openSettings: (category?: SettingsSection) => void;
  openNewTask: (workspaceId?: string | null) => void;
  openCompare: (comparisonId?: string | null) => void;
  openNewCompare: (prefill?: CompareDraftPrefill | null) => void;
  selectComparison: (comparisonId: string | null) => void;
  clearCompareDraftPrefill: () => void;
  openWorkflows: (workflowId?: string | null) => void;
  selectWorkflow: (workflowId: string | null) => void;
  openSchedules: (scheduleId?: string | null) => void;
  openUsage: () => void;
  selectSchedule: (scheduleId: string | null) => void;
  openCreateScheduleDialog: (initial?: ScheduleDialogInitial | null) => void;
  openEditScheduleDialog: (schedule: ScheduledTask) => void;
  closeScheduleDialog: () => void;
  setNewTaskWorkspaceId: (workspaceId: string | null) => void;
  goBack: () => void;
  goForward: () => void;
  pruneNavigationHistory: (validTaskIds: ReadonlySet<string>) => void;
  resetNavigationHistory: () => void;
  openRightPanel: (tab: RightTab, payload?: RightPanelPayload) => void;
  toggleSidebar: () => void;
  toggleRightPanel: () => void;
  setApprovalInboxAnchor: (anchor: ApprovalInboxAnchor) => void;
  setSidebarFilters: (patch: Partial<SidebarFilters>) => void;
  toggleGroup: (id: string) => void;
  reloadLayoutPrefs: () => void;
  setPaletteOpen: (open: boolean) => void;
}

export const railMediaQuery = RAIL_MEDIA_QUERY;
export const drawerMediaQuery = DRAWER_MEDIA_QUERY;

/** Returns whether a wide view should auto-collapse the desktop sidebar at the given viewport width. */
export function isSidebarAutoCollapsedForView(
  view: View,
  viewportWidth: number,
): boolean {
  return (
    isWideView(view) &&
    viewportWidth >= NARROW_SIDEBAR_BREAKPOINT &&
    viewportWidth < WIDE_VIEW_SIDEBAR_COLLAPSE_BREAKPOINT
  );
}

/** Computes effective desktop sidebar visibility while keeping chat sidebar preferences intact across wide views. */
export function isDesktopSidebarVisible(
  state: Pick<UiState, "view" | "sidebarCollapsed" | "wideViewSidebarExpanded">,
  viewportWidth: number,
): boolean {
  if (viewportWidth < NARROW_SIDEBAR_BREAKPOINT) return false;
  if (isSidebarAutoCollapsedForView(state.view, viewportWidth)) {
    return state.wideViewSidebarExpanded;
  }
  return !state.sidebarCollapsed;
}

/** Navigation and shell state shared by all feature packages. */
export const useUiStore = create<UiState>((set, get) => {
  let scrollNonce = 0;
  function navigateHistory(delta: -1 | 1) {
    const state = get();
    const { tasks, ready } = useTasksStore.getState();
    let history = state.navHistory;
    let index = state.navIndex;

    if (ready || tasks.length > 0) {
      const validIds = new Set(tasks.map((task) => task.id));
      const pruned = pruneNavEntries(history, index, validIds);
      history = pruned.navHistory;
      index = pruned.navIndex;
      if (
        history.length !== state.navHistory.length ||
        index !== state.navIndex
      ) {
        set(pruned);
      }
    }

    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= history.length) return;
    const target = history[targetIndex];

    if (target.selectedTaskId) {
      const task = tasks.find((item) => item.id === target.selectedTaskId);
      if (task && !isScratchWorkspace(task.workspaceId)) {
        useWorkspacesStore.getState().setActiveWorkspace(task.workspaceId);
      }
    }

    set((current) => ({
      view: target.view,
      selectedTaskId: target.selectedTaskId,
      pendingScrollTarget: null,
      newTaskWorkspaceId: target.newTaskWorkspaceId,
      ...(target.view === "bots"
        ? {
            selectedBotId:
              target.selectedBotId !== undefined
                ? target.selectedBotId
                : current.selectedBotId,
            selectedBotRunId:
              target.selectedBotRunId !== undefined
                ? target.selectedBotRunId
                : current.selectedBotRunId,
          }
        : {}),
      sidebarMobileOpen: false,
      wideViewSidebarExpanded:
        current.view === target.view ? current.wideViewSidebarExpanded : false,
      rightPanelPayload:
        current.selectedTaskId === target.selectedTaskId
          ? current.rightPanelPayload
          : undefined,
      navHistory: history,
      navIndex: targetIndex,
      canGoBack: targetIndex > 0,
      canGoForward: targetIndex < history.length - 1,
    }));
  }

  const initialLayout = loadLayoutPrefs();

  return {
    view: "main",
    selectedTaskId: null,
    pendingScrollTarget: null,
    newTaskWorkspaceId: null,
    settingsCategory: "general",
    settingsOpenNonce: 0,
    recentTaskIds: [],
    navHistory: [],
    navIndex: -1,
    canGoBack: false,
    canGoForward: false,
    sidebarCollapsed: initialLayout.sidebarCollapsed,
    sidebarMobileOpen: false,
    wideViewSidebarExpanded: false,
    approvalInboxAnchor: "rail",
    sidebarFilters: {
      query: "",
      provider: null,
      status: null,
      showArchived: false,
    },
    collapsedGroups: initialLayout.collapsedGroups,
    rightPanelOpen: false,
    rightTab: "changes",
    paletteOpen: false,
    selectedComparisonId: null,
    compareDraftPrefill: null,
    selectedWorkflowId: null,
    selectedScheduleId: null,
    scheduleDialogOpen: false,
    scheduleDialogInitial: null,
    selectedBotId: null,
    selectedBotRunId: null,
    selectedBotTab: "chat",
    botEditorDialogOpen: false,
    botEditorInitialTemplate: null,
    botReturnContext: null,
    missingBotTaskNotice: null,
    selectTask: (id) => {
      const task = useTasksStore
        .getState()
        .tasks.find((item) => item.id === id);
      if (task && !isScratchWorkspace(task.workspaceId))
        useWorkspacesStore.getState().setActiveWorkspace(task.workspaceId);
      set((state) => ({
        selectedTaskId: id,
        pendingScrollTarget: null,
        view: "main",
        sidebarMobileOpen: false,
        wideViewSidebarExpanded: false,
        botReturnContext:
          state.botReturnContext?.taskId === id ? state.botReturnContext : null,
        rightPanelPayload:
          state.selectedTaskId === id ? state.rightPanelPayload : undefined,
        recentTaskIds: [
          id,
          ...state.recentTaskIds.filter((item) => item !== id),
        ],
        ...pushNavSnapshot(state, {
          view: "main",
          selectedTaskId: id,
          newTaskWorkspaceId: state.newTaskWorkspaceId,
        }),
      }));
      if (task?.unread)
        void useTasksStore
          .getState()
          .update(id, { unread: false })
          .catch(() => toast(t("store.ui.markReadFailed"), "error"));
    },
    selectTaskAtSeq: (taskId, seq) => {
      get().selectTask(taskId);
      set({ pendingScrollTarget: { taskId, seq, nonce: ++scrollNonce } });
    },
    clearPendingScrollTarget: (nonce) => {
      if (nonce === undefined || get().pendingScrollTarget?.nonce === nonce)
        set({ pendingScrollTarget: null });
    },
    setView: (view) =>
      set((state) => {
        const nextWorkspaceId =
          view === "newTask" && state.view !== "newTask"
            ? null
            : state.newTaskWorkspaceId;
        return {
          view,
          sidebarMobileOpen: false,
          wideViewSidebarExpanded:
            state.view === view ? state.wideViewSidebarExpanded : false,
          newTaskWorkspaceId: nextWorkspaceId,
          ...pushNavSnapshot(state, {
            view,
            selectedTaskId: state.selectedTaskId,
            newTaskWorkspaceId: nextWorkspaceId,
            ...(view === "bots"
              ? {
                  selectedBotId: state.selectedBotId,
                  selectedBotRunId: state.selectedBotRunId,
                }
              : {}),
          }),
        };
      }),
    openBots: (botId, runId, tab) =>
      set((state) => {
        const nextBotId = botId !== undefined ? botId : state.selectedBotId;
        const botChanged = nextBotId !== state.selectedBotId;
        const nextRunId =
          runId !== undefined
            ? runId
            : botChanged
              ? null
              : state.selectedBotRunId;
        const nextTab = tab ?? state.selectedBotTab;
        return {
          view: "bots",
          selectedBotId: nextBotId,
          selectedBotRunId: nextRunId,
          selectedBotTab: nextTab,
          missingBotTaskNotice: null,
          sidebarMobileOpen: false,
          wideViewSidebarExpanded: false,
          ...pushNavSnapshot(state, {
            view: "bots",
            selectedTaskId: state.selectedTaskId,
            newTaskWorkspaceId: state.newTaskWorkspaceId,
            selectedBotId: nextBotId,
            selectedBotRunId: nextRunId,
          }),
        };
      }),
    selectBot: (botId, runId) =>
      set((state) => {
        const botChanged = botId !== state.selectedBotId;
        const nextRunId =
          runId !== undefined
            ? runId
            : botChanged
              ? null
              : state.selectedBotRunId;
        return {
          selectedBotId: botId,
          selectedBotRunId: nextRunId,
          missingBotTaskNotice: null,
          sidebarMobileOpen: false,
        };
      }),
    selectBotRun: (selectedBotRunId) => set({ selectedBotRunId }),
    setSelectedBotTab: (selectedBotTab) => set({ selectedBotTab }),
    openCreateBotDialog: (template = null) =>
      set({
        botEditorDialogOpen: true,
        botEditorInitialTemplate: template,
      }),
    closeCreateBotDialog: () =>
      set({
        botEditorDialogOpen: false,
        botEditorInitialTemplate: null,
      }),
    setBotReturnContext: (botReturnContext) => set({ botReturnContext }),
    clearBotReturnContext: () => set({ botReturnContext: null }),
    setMissingBotTaskNotice: (missingBotTaskNotice) =>
      set({ missingBotTaskNotice }),
    returnToBotRun: () => {
      const ctx = get().botReturnContext;
      if (!ctx) return;
      get().openBots(ctx.botId, ctx.runId, ctx.tab ?? "chat");
      set({ botReturnContext: null });
    },
    openSettings: (category = "general") =>
      set((state) => ({
        view: "settings",
        settingsCategory: category,
        settingsOpenNonce: state.settingsOpenNonce + 1,
        sidebarMobileOpen: false,
        wideViewSidebarExpanded: false,
        ...pushNavSnapshot(state, {
          view: "settings",
          selectedTaskId: state.selectedTaskId,
          newTaskWorkspaceId: state.newTaskWorkspaceId,
        }),
      })),
    openNewTask: (workspaceId = null) =>
      set((state) => ({
        view: "newTask",
        newTaskWorkspaceId: workspaceId,
        sidebarMobileOpen: false,
        wideViewSidebarExpanded: false,
        ...pushNavSnapshot(state, {
          view: "newTask",
          selectedTaskId: state.selectedTaskId,
          newTaskWorkspaceId: workspaceId,
        }),
      })),
    openCompare: (comparisonId) =>
      set((state) => ({
        view: "compare",
        selectedComparisonId:
          comparisonId !== undefined
            ? comparisonId
            : state.selectedComparisonId,
        sidebarMobileOpen: false,
        wideViewSidebarExpanded:
          state.view === "compare" ? state.wideViewSidebarExpanded : false,
        ...pushNavSnapshot(state, {
          view: "compare",
          selectedTaskId: state.selectedTaskId,
          newTaskWorkspaceId: state.newTaskWorkspaceId,
        }),
      })),
    openNewCompare: (prefill = null) =>
      set((state) => ({
        view: "compare",
        selectedComparisonId: null,
        compareDraftPrefill: prefill,
        sidebarMobileOpen: false,
        wideViewSidebarExpanded:
          state.view === "compare" ? state.wideViewSidebarExpanded : false,
        ...pushNavSnapshot(state, {
          view: "compare",
          selectedTaskId: state.selectedTaskId,
          newTaskWorkspaceId: state.newTaskWorkspaceId,
        }),
      })),
    selectComparison: (selectedComparisonId) =>
      set({ selectedComparisonId, sidebarMobileOpen: false }),
    clearCompareDraftPrefill: () => set({ compareDraftPrefill: null }),
    openWorkflows: (workflowId) =>
      set((state) => ({
        view: "workflows",
        selectedWorkflowId:
          workflowId !== undefined ? workflowId : state.selectedWorkflowId,
        sidebarMobileOpen: false,
        wideViewSidebarExpanded: false,
        ...pushNavSnapshot(state, {
          view: "workflows",
          selectedTaskId: state.selectedTaskId,
          newTaskWorkspaceId: state.newTaskWorkspaceId,
        }),
      })),
    selectWorkflow: (selectedWorkflowId) =>
      set({ selectedWorkflowId, sidebarMobileOpen: false }),
    openSchedules: (scheduleId = null) =>
      set((state) => ({
        view: "schedules",
        selectedScheduleId: scheduleId,
        sidebarMobileOpen: false,
        wideViewSidebarExpanded: false,
        ...pushNavSnapshot(state, {
          view: "schedules",
          selectedTaskId: state.selectedTaskId,
          newTaskWorkspaceId: state.newTaskWorkspaceId,
        }),
      })),
    openUsage: () =>
      set((state) => ({
        view: "usage",
        sidebarMobileOpen: false,
        wideViewSidebarExpanded:
          state.view === "usage" ? state.wideViewSidebarExpanded : false,
        ...pushNavSnapshot(state, {
          view: "usage",
          selectedTaskId: state.selectedTaskId,
          newTaskWorkspaceId: state.newTaskWorkspaceId,
        }),
      })),
    selectSchedule: (selectedScheduleId) =>
      set({ selectedScheduleId, sidebarMobileOpen: false }),
    openCreateScheduleDialog: (initial = null) =>
      set({
        scheduleDialogOpen: true,
        scheduleDialogInitial: initial,
      }),
    openEditScheduleDialog: (schedule) =>
      set({
        scheduleDialogOpen: true,
        scheduleDialogInitial: {
          scheduleId: schedule.id,
          title: schedule.title,
          prompt: schedule.prompt,
          workspaceId: schedule.workspaceId,
          repeatKind: schedule.repeatKind,
          timeOfDay: schedule.timeOfDay,
          daysOfWeek: [...schedule.daysOfWeek],
          intervalMinutes: schedule.intervalMinutes,
          runAt: schedule.runAt,
          enabled: schedule.enabled,
          notifyMode: schedule.notifyMode,
          newChatEachRun: schedule.newChatEachRun,
          provider: schedule.provider,
          model: schedule.model,
          effort: schedule.effort,
          approvalPolicy: schedule.approvalPolicy,
        },
      }),
    closeScheduleDialog: () =>
      set({
        scheduleDialogOpen: false,
        scheduleDialogInitial: null,
      }),
    setNewTaskWorkspaceId: (newTaskWorkspaceId) => set({ newTaskWorkspaceId }),
    goBack: () => navigateHistory(-1),
    goForward: () => navigateHistory(1),
    pruneNavigationHistory: (validTaskIds) =>
      set((state) =>
        pruneNavEntries(state.navHistory, state.navIndex, validTaskIds),
      ),
    resetNavigationHistory: () =>
      set({
        navHistory: [],
        navIndex: -1,
        canGoBack: false,
        canGoForward: false,
      }),
    openRightPanel: (tab, payload) =>
      set({
        rightTab: tab,
        rightPanelPayload: payload,
        rightPanelOpen: true,
        sidebarMobileOpen: false,
      }),
    toggleSidebar: () =>
      set((state) => {
        const width =
          typeof window === "undefined"
            ? WIDE_VIEW_SIDEBAR_COLLAPSE_BREAKPOINT
            : window.innerWidth;
        const rightPanelActive =
          state.view === "main" &&
          state.rightPanelOpen &&
          Boolean(state.selectedTaskId);
        if (
          isNarrowViewport() ||
          isSidebarAutoCollapsedForRightPanel(rightPanelActive, width)
        ) {
          return { sidebarMobileOpen: !state.sidebarMobileOpen };
        }
        if (isSidebarAutoCollapsedForView(state.view, width)) {
          return { wideViewSidebarExpanded: !state.wideViewSidebarExpanded };
        }
        const sidebarCollapsed = !state.sidebarCollapsed;
        saveLayoutPrefs({ sidebarCollapsed });
        return { sidebarCollapsed };
      }),
    toggleRightPanel: () =>
      set((state) => {
        const nextOpen = !state.rightPanelOpen;
        return {
          rightPanelOpen: nextOpen,
          ...(nextOpen ? { sidebarMobileOpen: false } : {}),
        };
      }),
    setApprovalInboxAnchor: (approvalInboxAnchor) =>
      set({ approvalInboxAnchor }),
    setSidebarFilters: (patch) =>
      set((state) => ({
        sidebarFilters: { ...state.sidebarFilters, ...patch },
      })),
    toggleGroup: (id) =>
      set(({ collapsedGroups }) => {
        const next = collapsedGroups.includes(id)
          ? collapsedGroups.filter((group) => group !== id)
          : [...collapsedGroups, id];
        saveLayoutPrefs({ collapsedGroups: next });
        return { collapsedGroups: next };
      }),
    reloadLayoutPrefs: () => {
      const prefs = loadLayoutPrefs();
      set({
        sidebarCollapsed: prefs.sidebarCollapsed,
        collapsedGroups: prefs.collapsedGroups,
      });
    },
    setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  };
});

useTasksStore.subscribe(({ tasks }, previous) => {
  if (tasks === previous.tasks || previous.tasks.length === 0) return;
  const existing = new Set(tasks.map((task) => task.id));
  const hadRemoval = previous.tasks.some((task) => !existing.has(task.id));
  if (!hadRemoval) return;
  useUiStore.getState().pruneNavigationHistory(existing);
});

/** Current task metadata, including updates received over IPC. */
export function useSelectedTask() {
  const id = useUiStore((state) => state.selectedTaskId);
  return useTasksStore((state) => state.tasks.find((task) => task.id === id));
}
