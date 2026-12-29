import { useEffect } from "react";
import { toast } from "../components/ui";
import { connectBotShellSync } from "../features/bot-shell/sync";
import { shouldShowOnboarding } from "../features/onboarding/should-show";
import { useProviderConfigsStore } from "../features/settings/provider-meta";
import { t } from "../i18n";
import { useProvidersStore } from "../stores/providers";
import { bindAppearance, useSettingsStore } from "../stores/settings";
import { useSshHostsStore } from "../stores/ssh-hosts";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { useWorkspacesStore } from "../stores/workspaces";
import { reportError } from "./actions";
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

  // Probe providers concurrently so initial UI interactivity never waits on CLI/network checks.
  const providersPromise = providers.load().then(() =>
    useProviderConfigsStore.getState().loadConfigs(
      useProvidersStore
        .getState()
        .providers.map(({ id }) => id)
        .filter((id) => !id.startsWith("ssh:")),
    ),
  );

  const localResults = await Promise.allSettled([
    settings.load(),
    tasks.load(),
    workspaces.load(),
    useSshHostsStore.getState().load(),
  ]);
  const [settingsResult, tasksResult, workspacesResult] = localResults;
  const error = localResults.find((result) => result.status === "rejected");
  if (error?.status === "rejected") reportError(error.reason);
  if (tasksResult.status === "rejected")
    useTasksStore.setState({ ready: true });

  const ui = useUiStore.getState();
  if (ui.view === "main" && !ui.selectedTaskId) {
    const current = useTasksStore.getState();
    if (
      settingsResult.status === "fulfilled" &&
      workspacesResult.status === "fulfilled" &&
      shouldShowOnboarding({ providers: [] })
    ) {
      ui.setView("onboarding");
    } else {
      const available = current.tasks.filter((task) => !task.archived);
      const first = available.sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (first) ui.selectTask(first.id);
      else ui.setView("newTask");
    }
  }

  try {
    await providersPromise;
    const afterUi = useUiStore.getState();
    if (
      settingsResult.status === "fulfilled" &&
      workspacesResult.status === "fulfilled" &&
      (afterUi.view === "main" || afterUi.view === "newTask") &&
      shouldShowOnboarding()
    ) {
      afterUi.setView("onboarding");
    }
  } catch (providerError) {
    if (!error) reportError(providerError);
  }
}

/** Starts data subscriptions and app-wide effects once per mounted shell. */
export function useBootstrap() {
  useEffect(() => {
    const cleanups = [
      bindAppearance(),
      bindShortcuts(),
      useTasksStore.getState().connect(),
      useProvidersStore.getState().connect(),
      connectBotShellSync(),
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

        const returnCtx = ui.botReturnContext;
        if (returnCtx && returnCtx.taskId === id) {
          useUiStore.setState({
            selectedTaskId: null,
            recentTaskIds: ui.recentTaskIds.filter((taskId) => taskId !== id),
            rightPanelPayload: undefined,
            botReturnContext: null,
            missingBotTaskNotice: {
              taskId: id,
              botId: returnCtx.botId,
              runId: returnCtx.runId,
              reason: "deleted",
            },
            selectedBotId: returnCtx.botId,
            selectedBotRunId: returnCtx.runId,
            selectedBotTab: returnCtx.tab ?? "chat",
            view: ui.view === "main" ? "bots" : ui.view,
          });
          toast(t("botShell.missingTask.deletedReturned"), "info");
          return;
        }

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
