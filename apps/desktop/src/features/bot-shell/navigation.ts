import type {
  BotId,
  BotRunId,
  BotStopReport,
  TaskId,
} from "@braid/protocol-ts";
import { toast } from "../../components/ui";
import { t } from "../../i18n";
import { api } from "../../lib/ipc";
import { parseBotError, useBotsStore } from "../../stores/bots";
import { useTasksStore } from "../../stores/tasks";
import {
  type BotReturnContext,
  type BotWorkspaceTab,
  useUiStore,
} from "../../stores/ui";

/** Opens the Bots workspace view, optionally targeting a specific Bot, Run, and tab. */
export function openBotWorkspace(
  botId?: BotId | null,
  runId?: BotRunId | null,
  tab: BotWorkspaceTab = "chat",
): void {
  const botsStore = useBotsStore.getState();
  const ui = useUiStore.getState();

  const resolvedBotId =
    botId !== undefined
      ? botId
      : (ui.selectedBotId ??
        botsStore.selectedBotId ??
        botsStore.summaries.find((item) => !item.archived)?.id ??
        null);

  const summary = resolvedBotId
    ? botsStore.summaries.find((item) => item.id === resolvedBotId)
    : undefined;
  const resolvedRunId =
    runId !== undefined ? runId : (summary?.currentRun?.id ?? null);

  ui.openBots(resolvedBotId, resolvedRunId, tab);
  botsStore.selectBot(resolvedBotId);
  if (resolvedRunId !== null) {
    botsStore.selectRun(resolvedRunId);
    void botsStore.loadRunDetail(resolvedRunId).catch(() => undefined);
  }
  if (!botsStore.summariesReady && !botsStore.summariesLoading) {
    void botsStore.loadSummaries().catch(() => undefined);
  }
}

/** Opens the global Bot creation dialog from sidebar, command palette, or workspace. */
export function openCreateBot(
  template: "handoffInspector" | null = null,
): void {
  useUiStore.getState().openCreateBotDialog(template);
}

export interface OpenBotTaskOptions {
  taskId: TaskId;
  botId: BotId;
  botName?: string;
  runId?: BotRunId | null;
  runGoalPreview?: string;
  tab?: BotWorkspaceTab;
  openDiff?: boolean;
}

/**
 * Jumps from a Bot Run into its linked original Braid Task (and optionally opens the Changes diff panel).
 * Gracefully handles deleted or unavailable tasks (`not_found`) without crashing or stranding the shell.
 */
export async function openTaskFromBotRun(
  options: OpenBotTaskOptions,
): Promise<boolean> {
  const {
    taskId,
    botId,
    runId = null,
    tab = "chat",
    openDiff = false,
  } = options;
  const botsStore = useBotsStore.getState();
  const summary = botsStore.summaries.find((item) => item.id === botId);
  const resolvedBotName =
    options.botName ??
    summary?.name ??
    botsStore.profilesById[botId]?.name ??
    botId;

  const resolvedRunId = runId ?? summary?.currentRun?.id ?? null;

  try {
    const task = await api.taskGet(taskId);
    useTasksStore.getState().upsert(task);

    const ui = useUiStore.getState();
    ui.setMissingBotTaskNotice(null);
    ui.selectTask(task.id);

    if (resolvedRunId) {
      const ctx: BotReturnContext = {
        botId,
        botName: resolvedBotName,
        runId: resolvedRunId,
        runGoalPreview:
          options.runGoalPreview ?? summary?.currentRun?.goalPreview,
        taskId: task.id,
        tab,
      };
      useUiStore.getState().setBotReturnContext(ctx);
    }

    if (openDiff) {
      useUiStore.getState().openRightPanel("changes");
    }
    return true;
  } catch (error) {
    const code =
      error &&
      typeof error === "object" &&
      "code" in error &&
      typeof (error as { code: unknown }).code === "string"
        ? (error as { code: string }).code
        : "not_found";

    useUiStore.getState().setMissingBotTaskNotice({
      taskId,
      botId,
      runId: resolvedRunId,
      reason: code,
    });
    toast(t("botShell.missingTask.toast"), "info");

    // Refresh Run detail & summaries so backend `taskMissing` markers stay current.
    if (resolvedRunId) {
      void botsStore.loadRunDetail(resolvedRunId).catch(() => undefined);
    }
    void botsStore.refreshSummaries().catch(() => undefined);
    return false;
  }
}

/** Returns from an inspected Bot-managed Task back to the originating Bot Run and refreshes its state. */
export function returnToOriginBotRun(
  fallbackContext?: BotReturnContext | null,
): void {
  const ui = useUiStore.getState();
  const ctx = ui.botReturnContext ?? fallbackContext ?? null;
  if (!ctx) return;

  ui.setBotReturnContext(null);
  openBotWorkspace(ctx.botId, ctx.runId, ctx.tab ?? "chat");
  void useBotsStore
    .getState()
    .refreshSummaries()
    .catch(() => undefined);
}

/**
 * Stops all currently active Bot-managed runs (strictly excluding ordinary user sessions)
 * and surfaces explicit requested / unverified counts via toast feedback.
 */
export async function stopAllBotsWithFeedback(): Promise<BotStopReport | null> {
  try {
    const report = await useBotsStore.getState().stopAll();
    if (report.unverifiedCount > 0) {
      toast(
        t("bots.stopAllUnverified", {
          requested: report.requestedCount,
          unverified: report.unverifiedCount,
        }),
        "error",
      );
    } else if (report.requestedCount > 0) {
      toast(t("bots.stopAllDone", { count: report.requestedCount }));
    } else {
      toast(t("bots.stopAllNone"), "info");
    }
    return report;
  } catch (error) {
    const parsed = parseBotError(error);
    toast(parsed.message || t("common.operationFailedRetry"), "error");
    return null;
  }
}
