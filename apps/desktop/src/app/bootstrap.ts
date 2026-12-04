import { useEffect } from "react";
import { isMockApi } from "../lib/ipc";
import { useProvidersStore } from "../stores/providers";
import { bindAppearance, useSettingsStore } from "../stores/settings";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { useWorkspacesStore } from "../stores/workspaces";
import { reportError } from "./actions";
import {
  demoProviders,
  demoTasks,
  demoWorkspaces,
  wantsDevFixtures,
} from "./dev-fixtures";
import { bindShortcuts } from "./shortcuts";

let initialization: Promise<void> | undefined;

function initialize() {
  initialization ??= load();
  return initialization;
}

async function load() {
  const settings = useSettingsStore.getState();
  const tasks = useTasksStore.getState();
  const providers = useProvidersStore.getState();
  const workspaces = useWorkspacesStore.getState();
  const results = await Promise.allSettled([
    settings.load(),
    tasks.load(),
    providers.load(),
    workspaces.load(),
  ]);
  const [settingsResult, tasksResult, providersResult, workspacesResult] =
    results;
  const error = results.find((result) => result.status === "rejected");
  if (error?.status === "rejected") reportError(error.reason);
  if (tasksResult.status === "rejected")
    useTasksStore.setState({ ready: true });

  const noData =
    !useTasksStore.getState().tasks.length &&
    !useWorkspacesStore.getState().workspaces.length &&
    !useProvidersStore.getState().providers.length;
  if (
    wantsDevFixtures() &&
    noData &&
    workspacesResult.status === "fulfilled" &&
    tasksResult.status === "fulfilled" &&
    providersResult.status === "fulfilled"
  ) {
    useWorkspacesStore.setState({
      workspaces: demoWorkspaces,
      activeWorkspaceId: demoWorkspaces[0].id,
    });
    useProvidersStore.setState({ providers: demoProviders });
    useTasksStore.setState({ tasks: demoTasks, demo: true });
  }

  const ui = useUiStore.getState();
  if (ui.view !== "main" || ui.selectedTaskId) return;
  const current = useTasksStore.getState();
  if (
    !isMockApi &&
    settingsResult.status === "fulfilled" &&
    providersResult.status === "fulfilled" &&
    (!useSettingsStore.getState().settings.onboarded ||
      !useProvidersStore
        .getState()
        .providers.some((provider) => provider.status === "ready"))
  ) {
    ui.setView("onboarding");
    return;
  }
  const available = current.tasks.filter((task) => !task.archived);
  const first = current.demo
    ? available[0]
    : available.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (first) ui.selectTask(first.id);
  else ui.setView("newTask");
}

/** Starts data subscriptions and app-wide effects once per mounted shell. */
export function useBootstrap() {
  useEffect(() => {
    const cleanups = [
      bindAppearance(),
      bindShortcuts(),
      useTasksStore.getState().connect(),
      useProvidersStore.getState().connect(),
      useTasksStore.subscribe(({ tasks }, previous) => {
        const ui = useUiStore.getState();
        const id = ui.selectedTaskId;
        if (
          !id ||
          tasks === previous.tasks ||
          tasks.some((task) => task.id === id)
        )
          return;
        if (!previous.tasks.some((task) => task.id === id)) return;
        useUiStore.setState({
          selectedTaskId: null,
          recentTaskIds: ui.recentTaskIds.filter((taskId) => taskId !== id),
          rightPanelPayload: undefined,
          view: ui.view === "main" ? "newTask" : ui.view,
        });
      }),
    ];
    void initialize();
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, []);
}
