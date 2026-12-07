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
  IconButton,
  ScrollArea,
  Switch,
  toast,
} from "../../components/ui";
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
  if (status === "succeeded") {
    return (
      <span className="schedule-run-status" data-status="succeeded">
        <CheckCircle2 size={12} aria-hidden="true" />
        <span>成功</span>
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="schedule-run-status" data-status="failed">
        <XCircle size={12} aria-hidden="true" />
        <span>失败</span>
      </span>
    );
  }
  if (status === "cancelled") {
    return (
      <span className="schedule-run-status" data-status="cancelled">
        <CircleSlash size={12} aria-hidden="true" />
        <span>已取消</span>
      </span>
    );
  }
  return (
    <span className="schedule-run-status" data-status="running">
      <Loader2 size={12} aria-hidden="true" />
      <span>运行中</span>
    </span>
  );
}

const EMPTY_RUNS: readonly ScheduledTaskRun[] = [];

function ScheduleDetail({ schedule }: { schedule: ScheduledTask }) {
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
    : "自由会话";
  const providerDisplay = schedule.provider
    ? (() => {
        const info = providers.find((item) => item.id === schedule.provider);
        return info ? providerLabel(info) : schedule.provider;
      })()
    : "自动默认";

  async function handleToggleEnabled(nextEnabled: boolean) {
    try {
      await updateSchedule(schedule.id, { enabled: nextEnabled });
      toast(nextEnabled ? "已启用定时任务" : "已暂停定时任务");
    } catch (error) {
      reportError(error);
    }
  }

  async function handleRunNow() {
    try {
      const run = await runNow(schedule.id);
      if (run.status === "failed") {
        toast(run.error || "执行失败", "error");
      } else {
        toast(`已触发「${schedule.title}」`);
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
      toast("已删除定时任务");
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
          <span>返回安排任务模板</span>
        </button>

        <section className="schedule-detail-card" aria-label="定时任务概览">
          <div className="schedule-detail-header">
            <div className="schedule-detail-title-group">
              <div className="schedule-detail-title-row">
                <h1 className="schedule-detail-title">{schedule.title}</h1>
                <div className="schedule-detail-switch">
                  <Switch
                    aria-label={
                      schedule.enabled ? "暂停定时任务" : "启用定时任务"
                    }
                    checked={schedule.enabled}
                    onCheckedChange={(checked) =>
                      void handleToggleEnabled(checked)
                    }
                  />
                  <span>{schedule.enabled ? "已启用" : "已暂停"}</span>
                </div>
              </div>
              <div className="schedule-detail-next">
                {formatRepeatSummary(schedule)} ·{" "}
                {schedule.enabled
                  ? `下次运行：${formatNextRunRelative(schedule.nextRunAt)}`
                  : "已暂停自动调度"}{" "}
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
                <span>{running ? "运行中…" : "立即运行"}</span>
              </Button>
              <Button onClick={() => openEditScheduleDialog(schedule)}>
                <Pencil size={13} aria-hidden="true" />
                <span>编辑</span>
              </Button>
              <Button
                variant="danger"
                onClick={() => setConfirmDeleteOpen(true)}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>删除</span>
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
            <Chip>Agent：{providerDisplay}</Chip>
            {schedule.model && <Chip>模型：{schedule.model}</Chip>}
            {schedule.effort && (
              <Chip>思考强度：{effortLabels[schedule.effort]}</Chip>
            )}
            <Chip>审批：{scheduleApprovalLabels[schedule.approvalPolicy]}</Chip>
            <Chip>
              {schedule.newChatEachRun ? "每次运行新聊天" : "复用同一会话"}
            </Chip>
            <Chip>通知：{notifyModeLabels[schedule.notifyMode]}</Chip>
          </div>
        </section>

        <section className="schedule-detail-section" aria-label="定时任务指令">
          <div className="schedule-detail-section-head">
            <h2 className="schedule-detail-section-title">任务指令</h2>
          </div>
          <div className="schedule-prompt-box">{schedule.prompt}</div>
        </section>

        <section className="schedule-detail-section" aria-label="运行历史">
          <div className="schedule-detail-section-head">
            <h2 className="schedule-detail-section-title">
              运行历史（{runs.length}）
            </h2>
            <IconButton
              label="刷新运行历史"
              disabled={refreshingRuns}
              onClick={() => void handleRefreshRuns()}
            >
              <RefreshCw size={14} />
            </IconButton>
          </div>

          {runs.length === 0 ? (
            <div className="schedule-runs-empty">
              暂无运行记录，点击右上角「立即运行」可立即测试执行。
            </div>
          ) : (
            <div className="schedule-runs-list">
              {runs.map((run) => (
                <div key={run.id} className="schedule-run-row">
                  <div className="schedule-run-main">
                    <div className="schedule-run-top">
                      <RunStatusBadge status={run.status} />
                      <span className="schedule-run-trigger">
                        {run.triggeredBy === "manual" ? "手动运行" : "定时触发"}
                      </span>
                      <span className="schedule-run-time">
                        <Clock
                          size={11}
                          style={{ verticalAlign: "-1px", marginRight: 4 }}
                          aria-hidden="true"
                        />
                        {formatTimestamp(run.startedAt)} ·{" "}
                        {formatDurationMs(run.startedAt, run.finishedAt)}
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
                      <span>查看对话</span>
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
          <Dialog.Content aria-describedby={undefined}>
            <Dialog.Title asChild>
              <h2>删除定时任务</h2>
            </Dialog.Title>
            <p>
              确认删除「{schedule.title}
              」？删除后将停止后续自动调度并清除关联运行历史，但不会删除已生成的历史对话。
            </p>
            <div className="dialog-actions">
              <Button
                variant="ghost"
                onClick={() => setConfirmDeleteOpen(false)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
              >
                {deleting ? "删除中…" : "确认删除"}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Root>
      </div>
    </ScrollArea>
  );
}

/** Main right pane for the Schedules workspace: Codex template home or selected schedule detail. */
export function SchedulesView() {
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
          <h1 className="schedules-hero-title">安排任务</h1>
          <p className="schedules-hero-subtitle">
            Braid 可按计划自动驱动 Agent
            处理周期性检查与汇总，最小化到托盘后仍持续生效。
          </p>
          <div className="schedules-hero-actions">
            <Button
              variant="primary"
              onClick={() => openCreateScheduleDialog()}
            >
              <Plus size={14} aria-hidden="true" />
              <span>新建定时任务</span>
            </Button>
          </div>
        </header>

        <section aria-label="定时任务快捷模板">
          <p className="schedules-template-section-label">从模板快速开始</p>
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
