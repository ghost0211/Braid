import type { ScheduledTask, ScheduledTaskRun } from "@braid/protocol-ts";
import {
  ArrowLeft,
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  CircleSlash,
  ClipboardList,
  Clock,
  FileDiff,
  Folder,
  GitBranch,
  Loader2,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TestTube2,
  Trash2,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Chip,
  Dialog,
  DialogFooter,
  IconButton,
  ScrollArea,
  Switch,
  toast,
} from "../../components/ui";
import { useI18n, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSchedulesStore } from "../../stores/schedules";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { effortLabels, providerLabel } from "../composer/options";
import {
  formatDurationMs,
  formatNextRunRelative,
  formatRepeatSummary,
  formatTimestamp,
  formatTimezoneLabel,
  notifyModeLabels,
  type ScheduleTemplate,
  type ScheduleTemplateIcon,
  scheduleApprovalLabels,
  scheduleTemplates,
} from "./templates";
import "./schedules.css";

function TemplateIcon({ icon }: { icon: ScheduleTemplateIcon }) {
  switch (icon) {
    case "diff":
      return <FileDiff size={16} aria-hidden="true" />;
    case "test":
      return <TestTube2 size={16} aria-hidden="true" />;
    case "shield":
      return <ShieldCheck size={16} aria-hidden="true" />;
    case "todo":
      return <ClipboardList size={16} aria-hidden="true" />;
    case "branch":
      return <GitBranch size={16} aria-hidden="true" />;
    case "brief":
      return <Sparkles size={16} aria-hidden="true" />;
  }
}

function RunStatusBadge({ status }: { status: string }) {
  const t = useT();
  if (status === "succeeded") {
    return (
      <span className="schedule-run-status" data-status="succeeded">
        <CheckCircle2 size={12} aria-hidden="true" />
        <span>{t("schedules.detail.statusSucceeded")}</span>
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="schedule-run-status" data-status="failed">
        <XCircle size={12} aria-hidden="true" />
        <span>{t("status.task.failed")}</span>
      </span>
    );
  }
  if (status === "cancelled") {
    return (
      <span className="schedule-run-status" data-status="cancelled">
        <CircleSlash size={12} aria-hidden="true" />
        <span>{t("status.task.cancelled")}</span>
      </span>
    );
  }
  return (
    <span className="schedule-run-status" data-status="running">
      <Loader2 size={12} aria-hidden="true" />
      <span>{t("status.task.running")}</span>
    </span>
  );
}

const EMPTY_RUNS: readonly ScheduledTaskRun[] = [];

function ScheduleDetail({ schedule }: { schedule: ScheduledTask }) {
  const { locale, t } = useI18n();
  const runs = useSchedulesStore(
    (state) => state.runsBySchedule[schedule.id] ?? EMPTY_RUNS,
  );
  const running = useSchedulesStore((state) =>
    Boolean(state.runningIds[schedule.id]),
  );
  const loadRuns = useSchedulesStore((state) => state.loadRuns);
  const updateSchedule = useSchedulesStore((state) => state.update);
  const removeSchedule = useSchedulesStore((state) => state.remove);
  const runNow = useSchedulesStore((state) => state.runNow);

  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const providers = useProvidersStore((state) => state.providers);

  const selectSchedule = useUiStore((state) => state.selectSchedule);
  const openEditScheduleDialog = useUiStore(
    (state) => state.openEditScheduleDialog,
  );
  const selectTask = useUiStore((state) => state.selectTask);

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [refreshingRuns, setRefreshingRuns] = useState(false);

  useEffect(() => {
    void loadRuns(schedule.id).catch(reportError);
  }, [schedule.id, loadRuns]);

  const workspaceName = schedule.workspaceId
    ? (workspaces.find((ws) => ws.id === schedule.workspaceId)?.name ??
      schedule.workspaceId)
    : t("importSessions.freeChat");
  const providerDisplay = schedule.provider
    ? (() => {
        const info = providers.find((item) => item.id === schedule.provider);
        return info ? providerLabel(info) : schedule.provider;
      })()
    : t("schedules.form.autoDefault");

  async function handleToggleEnabled(nextEnabled: boolean) {
    try {
      await updateSchedule(schedule.id, { enabled: nextEnabled });
      toast(
        nextEnabled ? t("schedules.enabledToast") : t("schedules.pausedToast"),
      );
    } catch (error) {
      reportError(error);
    }
  }

  async function handleRunNow() {
    try {
      const run = await runNow(schedule.id);
      if (run.status === "failed") {
        toast(run.error || t("schedules.runFailed"), "error");
      } else {
        toast(t("schedules.triggeredToast", { title: schedule.title }));
      }
    } catch (error) {
      reportError(error);
    }
  }

  async function handleRefreshRuns() {
    setRefreshingRuns(true);
    try {
      await loadRuns(schedule.id);
    } catch (error) {
      reportError(error);
    } finally {
      setRefreshingRuns(false);
    }
  }

  async function handleConfirmDelete() {
    if (deleting) return;
    setDeleting(true);
    try {
      await removeSchedule(schedule.id);
      toast(t("schedules.deletedToast"));
      setConfirmDeleteOpen(false);
    } catch (error) {
      reportError(error);
    } finally {
      setDeleting(false);
    }
  }

  async function handleOpenRunTask(run: ScheduledTaskRun) {
    if (!run.taskId) return;
    try {
      const tasksStore = useTasksStore.getState();
      if (!tasksStore.tasks.some((item) => item.id === run.taskId)) {
        const fetched = await api.taskGet(run.taskId);
        tasksStore.upsert(fetched);
      }
      selectTask(run.taskId);
    } catch (error) {
      reportError(error);
    }
  }

  return (
    <ScrollArea className="schedules-scroll">
      <div className="schedule-detail">
        <button
          type="button"
          className="schedule-detail-back"
          onClick={() => selectSchedule(null)}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{t("schedules.detail.backTemplates")}</span>
        </button>

        <section
          className="schedule-detail-card"
          aria-label={t("schedules.detail.overviewAria")}
        >
          <div className="schedule-detail-header">
            <div className="schedule-detail-title-group">
              <div className="schedule-detail-title-row">
                <h1 className="schedule-detail-title">{schedule.title}</h1>
                <div className="schedule-detail-switch">
                  <Switch
                    aria-label={
                      schedule.enabled
                        ? t("schedules.detail.pauseAria")
                        : t("schedules.detail.enableAria")
                    }
                    checked={schedule.enabled}
                    onCheckedChange={(checked) =>
                      void handleToggleEnabled(checked)
                    }
                  />
                  <span>
                    {schedule.enabled
                      ? t("common.enabled")
                      : t("common.paused")}
                  </span>
                </div>
              </div>
              <div className="schedule-detail-next">
                {formatRepeatSummary(schedule, locale)} ·{" "}
                {schedule.enabled
                  ? t("schedules.detail.nextRun", {
                      time: formatNextRunRelative(schedule.nextRunAt, locale),
                    })
                  : t("schedules.detail.pausedAuto")}{" "}
                ({formatTimezoneLabel(schedule.timezoneOffsetMinutes)})
              </div>
            </div>

            <div className="schedule-detail-actions">
              <Button
                variant="primary"
                disabled={running}
                onClick={() => void handleRunNow()}
              >
                <Play size={13} aria-hidden="true" />
                <span>
                  {running
                    ? t("schedules.detail.running")
                    : t("schedules.runNow")}
                </span>
              </Button>
              <Button onClick={() => openEditScheduleDialog(schedule)}>
                <Pencil size={13} aria-hidden="true" />
                <span>{t("common.edit")}</span>
              </Button>
              <Button
                variant="danger"
                onClick={() => setConfirmDeleteOpen(true)}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{t("common.delete")}</span>
              </Button>
            </div>
          </div>

          <div className="schedule-detail-tags">
            <Chip>
              {schedule.workspaceId ? (
                <Folder size={12} aria-hidden="true" />
              ) : (
                <MessageSquare size={12} aria-hidden="true" />
              )}
              <span>{workspaceName}</span>
            </Chip>
            <Chip>
              {t("schedules.detail.agentTag", { name: providerDisplay })}
            </Chip>
            {schedule.model && (
              <Chip>
                {t("schedules.detail.modelTag", { model: schedule.model })}
              </Chip>
            )}
            {schedule.effort && (
              <Chip>
                {t("schedules.detail.effortTag", {
                  effort: effortLabels[schedule.effort],
                })}
              </Chip>
            )}
            <Chip>
              {t("schedules.detail.approvalTag", {
                policy: scheduleApprovalLabels[schedule.approvalPolicy],
              })}
            </Chip>
            <Chip>
              {schedule.newChatEachRun
                ? t("schedules.detail.newChatTag")
                : t("schedules.detail.reuseChatTag")}
            </Chip>
            <Chip>
              {t("schedules.detail.notifyTag", {
                mode: notifyModeLabels[schedule.notifyMode],
              })}
            </Chip>
          </div>
        </section>

        <section
          className="schedule-detail-section"
          aria-label={t("schedules.detail.promptAria")}
        >
          <div className="schedule-detail-section-head">
            <h2 className="schedule-detail-section-title">
              {t("schedules.detail.promptHeading")}
            </h2>
          </div>
          <div className="schedule-prompt-box">{schedule.prompt}</div>
        </section>

        <section
          className="schedule-detail-section"
          aria-label={t("schedules.detail.historyAria")}
        >
          <div className="schedule-detail-section-head">
            <h2 className="schedule-detail-section-title">
              {t("schedules.detail.historyHeading", { count: runs.length })}
            </h2>
            <IconButton
              label={t("schedules.detail.refreshHistory")}
              disabled={refreshingRuns}
              onClick={() => void handleRefreshRuns()}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </IconButton>
          </div>

          {runs.length === 0 ? (
            <div className="schedule-runs-empty">
              {t("schedules.detail.noRuns")}
            </div>
          ) : (
            <div className="schedule-runs-list">
              {runs.map((run) => (
                <div key={run.id} className="schedule-run-row">
                  <div className="schedule-run-main">
                    <div className="schedule-run-top">
                      <RunStatusBadge status={run.status} />
                      <span className="schedule-run-trigger">
                        {run.triggeredBy === "manual"
                          ? t("schedules.detail.triggerManual")
                          : t("schedules.detail.triggerScheduled")}
                      </span>
                      <span className="schedule-run-time">
                        <Clock
                          size={11}
                          style={{ verticalAlign: "-1px", marginRight: 4 }}
                          aria-hidden="true"
                        />
                        {formatTimestamp(run.startedAt, locale)} ·{" "}
                        {formatDurationMs(
                          run.startedAt,
                          run.finishedAt,
                          locale,
                        )}
                      </span>
                    </div>
                    {run.error && (
                      <p className="schedule-run-error">{run.error}</p>
                    )}
                  </div>
                  {run.taskId && (
                    <Button
                      variant="ghost"
                      onClick={() => void handleOpenRunTask(run)}
                    >
                      <span>{t("schedules.detail.viewChat")}</span>
                      <ArrowUpRight size={13} aria-hidden="true" />
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <Dialog.Root
          open={confirmDeleteOpen}
          onOpenChange={setConfirmDeleteOpen}
        >
          <Dialog.Content size="sm" aria-describedby={undefined}>
            <Dialog.Title asChild>
              <h2>{t("schedules.deleteTitle")}</h2>
            </Dialog.Title>
            <p>{t("schedules.deleteDesc", { title: schedule.title })}</p>
            <DialogFooter>
              <Button
                variant="ghost"
                onClick={() => setConfirmDeleteOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
              >
                {deleting ? t("common.deleting") : t("common.confirmDelete")}
              </Button>
            </DialogFooter>
          </Dialog.Content>
        </Dialog.Root>
      </div>
    </ScrollArea>
  );
}

/** Main right pane for the Schedules workspace: Codex template home or selected schedule detail. */
export function SchedulesView() {
  const t = useT();
  const schedules = useSchedulesStore((state) => state.schedules);
  const selectedScheduleId = useUiStore((state) => state.selectedScheduleId);
  const openCreateScheduleDialog = useUiStore(
    (state) => state.openCreateScheduleDialog,
  );
  const activeWorkspaceId = useWorkspacesStore(
    (state) => state.activeWorkspaceId,
  );

  const selectedSchedule =
    schedules.find((item) => item.id === selectedScheduleId) ?? null;

  if (selectedSchedule) {
    return <ScheduleDetail schedule={selectedSchedule} />;
  }

  function openTemplate(template: ScheduleTemplate) {
    openCreateScheduleDialog({
      title: template.title,
      prompt: template.prompt,
      repeatKind: template.repeatKind,
      timeOfDay: template.timeOfDay,
      daysOfWeek: template.daysOfWeek ? [...template.daysOfWeek] : undefined,
      workspaceId: template.freeChat ? null : activeWorkspaceId,
    });
  }

  return (
    <ScrollArea className="schedules-scroll">
      <div className="schedules-home">
        <header className="schedules-hero">
          <div className="schedules-hero-emblem" aria-hidden="true">
            <CalendarClock size={22} strokeWidth={1.8} />
          </div>
          <h1 className="schedules-hero-title">{t("schedules.home.title")}</h1>
          <p className="schedules-hero-subtitle">
            {t("schedules.home.subtitle")}
          </p>
          <div className="schedules-hero-actions">
            <Button
              variant="primary"
              onClick={() => openCreateScheduleDialog()}
            >
              <Plus size={14} aria-hidden="true" />
              <span>{t("schedules.home.newButton")}</span>
            </Button>
          </div>
        </header>

        <section aria-label={t("schedules.home.templatesAria")}>
          <p className="schedules-template-section-label">
            {t("schedules.home.templatesHeading")}
          </p>
          <div className="schedules-template-grid">
            {scheduleTemplates.map((template) => (
              <button
                key={template.id}
                type="button"
                className="schedules-template-card"
                onClick={() => openTemplate(template)}
              >
                <div className="schedules-template-card-top">
                  <span className="schedules-template-icon">
                    <TemplateIcon icon={template.icon} />
                  </span>
                  <span className="schedules-template-badge">
                    {template.scheduleBadge}
                  </span>
                </div>
                <h2 className="schedules-template-title">{template.title}</h2>
                <p className="schedules-template-desc">
                  {template.description}
                </p>
              </button>
            ))}
          </div>
        </section>
      </div>
    </ScrollArea>
  );
}
