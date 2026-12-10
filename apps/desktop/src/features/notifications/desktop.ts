import { addPluginListener, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { reportError } from "../../app/actions";
import { t } from "../../i18n";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  type NotificationKind,
  notificationLabels,
  useNotificationPreferences,
} from "./preferences";

interface NotificationAction {
  actionId: string;
  notification?: { extra?: { braidTaskId?: unknown } };
}

/** Connects the desktop notifications for this UI instance. */
export function bindDesktopNotifications() {
  if (!isTauri()) return () => undefined;

  const window = getCurrentWindow();
  let disposed = false;
  const actions = addPluginListener<NotificationAction>(
    "notification",
    "actionPerformed",
    (event) => {
      const taskId = event.notification?.extra?.braidTaskId;
      if (disposed || event.actionId !== "tap" || typeof taskId !== "string")
        return;
      void (async () => {
        await window.unminimize();
        await window.setFocus();
        const tasks = useTasksStore.getState();
        if (!tasks.tasks.some((task) => task.id === taskId)) {
          tasks.upsert(await api.taskGet(taskId));
        }
        useUiStore.getState().selectTask(taskId);
      })().catch(reportError);
    },
  );
  void actions.catch(reportError);

  async function notify(kind: NotificationKind, taskId: string, body: string) {
    if (!useNotificationPreferences.getState().enabled[kind]) return;
    await actions;
    if (
      disposed ||
      (await window.isFocused()) ||
      !useNotificationPreferences.getState().enabled[kind]
    )
      return;
    await invoke("plugin:notification|notify", {
      options: {
        title: `Braid · ${notificationLabels[kind]}`,
        body,
        extra: { braidTaskId: taskId },
      },
    });
    if (kind === "approval")
      await window.requestUserAttention(UserAttentionType.Informational);
  }

  const stopNotes = api.onNotification((note) => {
    // The core emits this only for requests that actually require user approval.
    if (note.kind === "approval")
      void notify("approval", note.taskId, note.message).catch(reportError);
  });
  const stopEvents = api.onTaskEvent(({ taskId, event }) => {
    if (
      event.type !== "turnCompleted" ||
      event.stopReason === "cancelled" ||
      event.stopReason === "error"
    )
      return;
    const task = useTasksStore
      .getState()
      .tasks.find((candidate) => candidate.id === taskId);
    void notify(
      "completed",
      taskId,
      task?.title ?? t("notifications.openTaskBody"),
    ).catch(reportError);
  });
  const stopTasks = useTasksStore.subscribe((state, previous) => {
    if (!previous.ready || state.tasks === previous.tasks) return;
    for (const task of state.tasks) {
      if (
        task.status !== "failed" ||
        previous.tasks.find((candidate) => candidate.id === task.id)?.status ===
          "failed"
      )
        continue;
      void notify("failed", task.id, task.lastActivity || task.title).catch(
        reportError,
      );
    }
  });
  return () => {
    disposed = true;
    stopNotes();
    stopEvents();
    stopTasks();
    void actions
      .then((listener) => listener.unregister())
      .catch(() => undefined);
  };
}
