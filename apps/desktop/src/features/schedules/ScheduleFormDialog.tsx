import type {
  ApprovalPolicy,
  Effort,
  ScheduleNotifyMode,
  ScheduleRepeatKind,
} from "@braid/protocol-ts";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Dialog,
  IconButton,
  Input,
  Switch,
  Textarea,
  toast,
} from "../../components/ui";
import { useProvidersStore } from "../../stores/providers";
import { useSchedulesStore } from "../../stores/schedules";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import {
  alignEffortForModel,
  effortLabels,
  providerLabel,
  useProviderModels,
} from "../composer/options";
import { useProviderConfigsStore } from "../settings/provider-meta";
import {
  formatTimezoneLabel,
  notifyModeOptions,
  repeatKindOptions,
  scheduleApprovalOptions,
  toDatetimeLocalValue,
  weekdayOptions,
} from "./templates";
import "./schedules.css";

const DEFAULT_EFFORTS: readonly Effort[] = [
  "low",
  "medium",
  "high",
  "xHigh",
  "max",
];

function todayIsoWeekday(): number {
  const day = new Date().getDay();
  return day === 0 ? 7 : day;
}

/** Global modal wrapper: avoids subscribing to domain stores while closed. */
export function ScheduleFormDialog() {
  const open = useUiStore((state) => state.scheduleDialogOpen);
  if (!open) return null;
  return <ScheduleFormDialogInner />;
}

/** Codex-style create/edit modal for scheduled tasks with collapsible advanced controls. */
function ScheduleFormDialogInner() {
  const open = useUiStore((state) => state.scheduleDialogOpen);
  const initial = useUiStore((state) => state.scheduleDialogInitial);
  const closeDialog = useUiStore((state) => state.closeScheduleDialog);
  const openSchedules = useUiStore((state) => state.openSchedules);

  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const allProviders = useProvidersStore((state) => state.providers);
  const providerConfigs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);
  const settings = useSettingsStore((state) => state.settings);

  const createSchedule = useSchedulesStore((state) => state.create);
  const updateSchedule = useSchedulesStore((state) => state.update);

  const editId = initial?.scheduleId ?? null;
  const isEditing = Boolean(editId);

  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [repeatKind, setRepeatKind] = useState<ScheduleRepeatKind>("daily");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([todayIsoWeekday()]);
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [runAtLocal, setRunAtLocal] = useState(() =>
    toDatetimeLocalValue(Date.now() + 3_600_000),
  );
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [notifyMode, setNotifyMode] = useState<ScheduleNotifyMode>("important");
  const [newChatEachRun, setNewChatEachRun] = useState(true);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<Effort | "">("");
  const [approvalPolicy, setApprovalPolicy] = useState<ApprovalPolicy>("ask");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const promptRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(initial?.title ?? "");
    setPrompt(initial?.prompt ?? "");
    setWorkspaceId(initial?.workspaceId ?? "");
    setRepeatKind(initial?.repeatKind ?? "daily");
    setTimeOfDay(initial?.timeOfDay ?? "09:00");
    setDaysOfWeek(
      initial?.daysOfWeek && initial.daysOfWeek.length > 0
        ? [...initial.daysOfWeek]
        : [todayIsoWeekday()],
    );
    setIntervalMinutes(Math.max(5, initial?.intervalMinutes ?? 60));
    setRunAtLocal(
      toDatetimeLocalValue(initial?.runAt ?? Date.now() + 3_600_000),
    );
    setEnabled(initial?.enabled ?? true);
    setNotifyMode(initial?.notifyMode ?? "important");
    setNewChatEachRun(initial?.newChatEachRun ?? true);
    setProvider(initial?.provider ?? "");
    setModel(initial?.model ?? "");
    setEffort(initial?.effort ?? "");
    setApprovalPolicy(
      initial?.approvalPolicy ?? settings.defaultApprovalPolicy,
    );
    setAdvancedOpen(false);
    setError("");
    setPending(false);
  }, [open, initial, settings.defaultApprovalPolicy]);

  const activeWorkspaces = useMemo(
    () => workspaces.filter((ws) => !ws.archived),
    [workspaces],
  );
  const selectedWorkspace = useMemo(
    () => activeWorkspaces.find((ws) => ws.id === workspaceId) ?? null,
    [activeWorkspaces, workspaceId],
  );
  const sshHostId = selectedWorkspace?.sshHostId ?? null;
  const sshHost = useMemo(
    () => hosts.find((host) => host.id === sshHostId) ?? null,
    [hosts, sshHostId],
  );

  const compatibleProviders = useMemo(
    () =>
      allProviders.filter(({ id, status }) =>
        sshHostId
          ? Boolean(sshHost?.enabled) &&
            status === "ready" &&
            id.startsWith(`ssh:${sshHostId}:`)
          : !id.startsWith("ssh:") && providerConfigs[id]?.enabled !== false,
      ),
    [allProviders, sshHostId, sshHost, providerConfigs],
  );

  const effectiveProviderId = useMemo(() => {
    if (provider) return provider;
    const ready = compatibleProviders.filter((item) => item.status === "ready");
    const preferred = [
      selectedWorkspace?.defaultProvider,
      sshHostId ? null : settings.defaultProvider,
    ]
      .map((candidate) => ready.find((item) => item.id === candidate)?.id)
      .find(Boolean);
    return preferred ?? ready[0]?.id ?? compatibleProviders[0]?.id;
  }, [
    provider,
    compatibleProviders,
    selectedWorkspace,
    sshHostId,
    settings.defaultProvider,
  ]);

  const { models } = useProviderModels(open ? effectiveProviderId : undefined);
  const selectedModelInfo = useMemo(
    () =>
      models.find((item) => item.id === model) ??
      models.find((item) => item.isDefault) ??
      models[0],
    [models, model],
  );
  const availableEfforts =
    selectedModelInfo && selectedModelInfo.efforts.length > 0
      ? selectedModelInfo.efforts
      : DEFAULT_EFFORTS;

  const timezoneOffsetMinutes = -new Date().getTimezoneOffset();
  const timezoneLabel = formatTimezoneLabel(timezoneOffsetMinutes);

  function toggleWeekday(day: number) {
    setDaysOfWeek((current) => {
      if (current.includes(day)) {
        if (current.length <= 1) return current;
        return current.filter((item) => item !== day);
      }
      return [...current, day].sort((a, b) => a - b);
    });
  }

  function handleWorkspaceChange(nextWorkspaceId: string) {
    setWorkspaceId(nextWorkspaceId);
    setProvider("");
    setModel("");
    setEffort("");
  }

  function handleProviderChange(nextProvider: string) {
    setProvider(nextProvider);
    setModel("");
    setEffort("");
  }

  function handleModelChange(nextModel: string) {
    setModel(nextModel);
    const matched = models.find((item) => item.id === nextModel);
    if (effort) {
      const aligned = alignEffortForModel(effort, matched);
      setEffort(aligned ?? "");
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt || pending) return;

    let parsedRunAt: number | null = null;
    if (repeatKind === "once") {
      const ts = new Date(runAtLocal).getTime();
      if (!Number.isFinite(ts)) {
        setError("请选择有效的运行日期与时间");
        return;
      }
      parsedRunAt = ts;
    }

    const normalizedInterval =
      repeatKind === "intervalMinutes"
        ? Math.max(5, Math.round(intervalMinutes || 60))
        : repeatKind === "hourly"
          ? 60
          : null;

    setPending(true);
    setError("");
    try {
      if (isEditing && editId) {
        await updateSchedule(editId, {
          title: title.trim(),
          prompt: trimmedPrompt,
          workspaceId: workspaceId || null,
          provider: provider || null,
          model: model || null,
          effort: effort || null,
          approvalPolicy,
          repeatKind,
          timeOfDay,
          daysOfWeek: repeatKind === "weekly" ? daysOfWeek : [],
          intervalMinutes: normalizedInterval,
          runAt: parsedRunAt,
          timezoneOffsetMinutes,
          enabled,
          notifyMode,
          newChatEachRun,
        });
        toast("已保存定时任务");
        closeDialog();
      } else {
        const created = await createSchedule({
          title: title.trim() || null,
          prompt: trimmedPrompt,
          workspaceId: workspaceId || null,
          provider: provider || null,
          model: model || null,
          effort: effort || null,
          approvalPolicy,
          repeatKind,
          timeOfDay,
          daysOfWeek: repeatKind === "weekly" ? daysOfWeek : [],
          intervalMinutes: normalizedInterval,
          runAt: parsedRunAt,
          timezoneOffsetMinutes,
          enabled,
          notifyMode,
          newChatEachRun,
        });
        toast("已创建定时任务");
        closeDialog();
        openSchedules(created.id);
      }
    } catch (failure) {
      const message =
        failure && typeof failure === "object" && "message" in failure
          ? String(failure.message)
          : String(failure);
      setError(message);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeDialog();
      }}
    >
      <Dialog.Content
        className="schedule-dialog"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          promptRef.current?.focus();
        }}
      >
        <div className="schedule-dialog-head">
          <Dialog.Title asChild>
            <h2>{isEditing ? "编辑定时任务" : "设置定时任务"}</h2>
          </Dialog.Title>
          <IconButton label="关闭弹窗" onClick={closeDialog}>
            <X size={15} />
          </IconButton>
        </div>

        <form
          className="schedule-dialog-form"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <div className="schedule-dialog-body">
            <Input
              className="schedule-dialog-title-input"
              aria-label="任务名称"
              placeholder="任务名称（留空自动生成）"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />

            <Textarea
              ref={promptRef}
              className="schedule-dialog-prompt"
              aria-label="任务说明"
              placeholder="说明…"
              rows={3}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
            />

            <div className="schedule-form-group">
              <div className="schedule-form-row">
                <label
                  htmlFor="schedule-field-workspace"
                  className="schedule-form-label"
                >
                  <span>项目</span>
                </label>
                <select
                  id="schedule-field-workspace"
                  className="schedule-form-select"
                  value={workspaceId}
                  onChange={(event) =>
                    handleWorkspaceChange(event.target.value)
                  }
                >
                  <option value="">自由会话（无项目）</option>
                  {activeWorkspaces.map((ws) => {
                    const hostName = ws.sshHostId
                      ? (hosts.find((h) => h.id === ws.sshHostId)?.name ??
                        ws.sshHostId)
                      : null;
                    return (
                      <option key={ws.id} value={ws.id}>
                        {hostName ? `${ws.name} (SSH · ${hostName})` : ws.name}
                      </option>
                    );
                  })}
                </select>
              </div>

              <div className="schedule-form-row">
                <label
                  htmlFor="schedule-field-repeat"
                  className="schedule-form-label"
                >
                  <span>重复</span>
                </label>
                <select
                  id="schedule-field-repeat"
                  className="schedule-form-select"
                  value={repeatKind}
                  onChange={(event) =>
                    setRepeatKind(event.target.value as ScheduleRepeatKind)
                  }
                >
                  {repeatKindOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              {repeatKind === "weekly" && (
                <div className="schedule-form-row schedule-form-row--stack">
                  <span className="schedule-form-label">星期</span>
                  <fieldset
                    className="schedule-weekday-pills"
                    aria-label="重复星期"
                  >
                    {weekdayOptions.map((day) => {
                      const selected = daysOfWeek.includes(day.value);
                      return (
                        <button
                          key={day.value}
                          type="button"
                          className="schedule-weekday-pill"
                          aria-label={day.label}
                          aria-pressed={selected}
                          data-selected={selected || undefined}
                          onClick={() => toggleWeekday(day.value)}
                        >
                          {day.short}
                        </button>
                      );
                    })}
                  </fieldset>
                </div>
              )}

              {repeatKind === "intervalMinutes" ? (
                <div className="schedule-form-row">
                  <label
                    htmlFor="schedule-field-interval"
                    className="schedule-form-label"
                  >
                    <span>运行间隔</span>
                    <span className="schedule-form-hint">最小 5 分钟</span>
                  </label>
                  <div className="schedule-form-inline">
                    <input
                      id="schedule-field-interval"
                      type="number"
                      min={5}
                      max={10080}
                      className="schedule-form-number-input"
                      value={intervalMinutes}
                      onChange={(event) =>
                        setIntervalMinutes(Number(event.target.value))
                      }
                    />
                    <span className="schedule-form-hint">分钟</span>
                  </div>
                </div>
              ) : repeatKind === "once" ? (
                <div className="schedule-form-row">
                  <label
                    htmlFor="schedule-field-run-at"
                    className="schedule-form-label"
                  >
                    <span>运行时间</span>
                    <span className="schedule-form-hint">
                      本地时间 ({timezoneLabel})
                    </span>
                  </label>
                  <input
                    id="schedule-field-run-at"
                    type="datetime-local"
                    className="schedule-form-datetime-input"
                    value={runAtLocal}
                    onChange={(event) => setRunAtLocal(event.target.value)}
                  />
                </div>
              ) : (
                <div className="schedule-form-row">
                  <label
                    htmlFor="schedule-field-time"
                    className="schedule-form-label"
                  >
                    <span>时间</span>
                    <span className="schedule-form-hint">
                      本地时间 ({timezoneLabel})
                    </span>
                  </label>
                  <input
                    id="schedule-field-time"
                    type="time"
                    className="schedule-form-time-input"
                    value={timeOfDay}
                    onChange={(event) => setTimeOfDay(event.target.value)}
                  />
                </div>
              )}
            </div>

            <button
              type="button"
              className="schedule-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
            >
              <span>高级</span>
              {advancedOpen ? (
                <ChevronUp size={15} aria-hidden="true" />
              ) : (
                <ChevronDown size={15} aria-hidden="true" />
              )}
            </button>

            {advancedOpen && (
              <div className="schedule-advanced-panel">
                <div className="schedule-capsule-row">
                  <span className="schedule-form-label">
                    在此电脑上运行（启用）
                  </span>
                  <Switch
                    aria-label="在此电脑上运行（启用）"
                    checked={enabled}
                    onCheckedChange={setEnabled}
                  />
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-notify"
                    className="schedule-form-label"
                  >
                    通知
                  </label>
                  <select
                    id="schedule-field-notify"
                    className="schedule-form-select"
                    value={notifyMode}
                    onChange={(event) =>
                      setNotifyMode(event.target.value as ScheduleNotifyMode)
                    }
                  >
                    {notifyModeOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="schedule-capsule-row">
                  <span className="schedule-form-label">
                    每次运行都开启新聊天
                  </span>
                  <Switch
                    aria-label="每次运行都开启新聊天"
                    checked={newChatEachRun}
                    onCheckedChange={setNewChatEachRun}
                  />
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-provider"
                    className="schedule-form-label"
                  >
                    Agent / Provider
                  </label>
                  <select
                    id="schedule-field-provider"
                    className="schedule-form-select"
                    value={provider}
                    onChange={(event) =>
                      handleProviderChange(event.target.value)
                    }
                  >
                    <option value="">自动默认</option>
                    {compatibleProviders.map((item) => (
                      <option key={item.id} value={item.id}>
                        {providerLabel(item)}
                        {item.status !== "ready" ? "（未就绪）" : ""}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-model"
                    className="schedule-form-label"
                  >
                    模型
                  </label>
                  <select
                    id="schedule-field-model"
                    className="schedule-form-select"
                    value={model}
                    onChange={(event) => handleModelChange(event.target.value)}
                  >
                    <option value="">默认模型</option>
                    {models.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.displayName}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-effort"
                    className="schedule-form-label"
                  >
                    思考强度
                  </label>
                  <select
                    id="schedule-field-effort"
                    className="schedule-form-select"
                    value={effort}
                    onChange={(event) =>
                      setEffort((event.target.value || "") as Effort | "")
                    }
                  >
                    <option value="">默认</option>
                    {availableEfforts.map((level) => (
                      <option key={level} value={level}>
                        {effortLabels[level]}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-approval"
                    className="schedule-form-label"
                  >
                    审批策略
                  </label>
                  <select
                    id="schedule-field-approval"
                    className="schedule-form-select"
                    value={approvalPolicy}
                    onChange={(event) =>
                      setApprovalPolicy(event.target.value as ApprovalPolicy)
                    }
                  >
                    {scheduleApprovalOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {error && (
              <p className="schedule-form-error" role="alert">
                {error}
              </p>
            )}
          </div>

          <div className="dialog-actions schedule-dialog-footer">
            <Button variant="ghost" onClick={closeDialog}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!prompt.trim() || pending}
            >
              {pending ? "保存中…" : isEditing ? "保存" : "创建"}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
