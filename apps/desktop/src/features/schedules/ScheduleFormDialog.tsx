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
import { useT } from "../../i18n";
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
  const t = useT();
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
        setError(t("schedules.form.invalidDateTime"));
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
        toast(t("schedules.savedToast"));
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
        toast(t("schedules.createdToast"));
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
            <h2>
              {isEditing
                ? t("schedules.form.editTitle")
                : t("schedules.form.createTitle")}
            </h2>
          </Dialog.Title>
          <IconButton
            label={t("schedules.form.closeAria")}
            onClick={closeDialog}
          >
            <X size={15} aria-hidden="true" />
          </IconButton>
        </div>

        <form
          className="schedule-dialog-form"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <div className="schedule-dialog-body">
            <Input
              className="schedule-dialog-title-input"
              aria-label={t("schedules.form.nameAria")}
              placeholder={t("schedules.form.namePlaceholder")}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />

            <Textarea
              ref={promptRef}
              className="schedule-dialog-prompt"
              aria-label={t("schedules.form.promptAria")}
              placeholder={t("schedules.form.promptPlaceholder")}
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
                  <span>{t("sidebar.projects")}</span>
                </label>
                <select
                  id="schedule-field-workspace"
                  className="schedule-form-select"
                  value={workspaceId}
                  onChange={(event) =>
                    handleWorkspaceChange(event.target.value)
                  }
                >
                  <option value="">{t("schedules.form.freeChatOption")}</option>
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
                  <span>{t("schedules.form.repeat")}</span>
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
                  <span className="schedule-form-label">
                    {t("schedules.form.weekday")}
                  </span>
                  <fieldset
                    className="schedule-weekday-pills"
                    aria-label={t("schedules.form.weekdayAria")}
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
                    <span>{t("schedules.form.interval")}</span>
                    <span className="schedule-form-hint">
                      {t("schedules.form.intervalMinHint")}
                    </span>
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
                    <span className="schedule-form-hint">
                      {t("settings.general.unitMinutes")}
                    </span>
                  </div>
                </div>
              ) : repeatKind === "once" ? (
                <div className="schedule-form-row">
                  <label
                    htmlFor="schedule-field-run-at"
                    className="schedule-form-label"
                  >
                    <span>{t("schedules.form.runAt")}</span>
                    <span className="schedule-form-hint">
                      {t("schedules.form.localTime", { tz: timezoneLabel })}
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
                    <span>{t("schedules.form.time")}</span>
                    <span className="schedule-form-hint">
                      {t("schedules.form.localTime", { tz: timezoneLabel })}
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
              <span>{t("schedules.form.advanced")}</span>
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
                    {t("schedules.form.runOnThisPc")}
                  </span>
                  <Switch
                    aria-label={t("schedules.form.runOnThisPc")}
                    checked={enabled}
                    onCheckedChange={setEnabled}
                  />
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-notify"
                    className="schedule-form-label"
                  >
                    {t("schedules.form.notify")}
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
                    {t("schedules.form.newChatEachRun")}
                  </span>
                  <Switch
                    aria-label={t("schedules.form.newChatEachRun")}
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
                    <option value="">{t("schedules.form.autoDefault")}</option>
                    {compatibleProviders.map((item) => (
                      <option key={item.id} value={item.id}>
                        {providerLabel(item)}
                        {item.status !== "ready"
                          ? t("schedules.form.notReadySuffix")
                          : ""}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-model"
                    className="schedule-form-label"
                  >
                    {t("composer.modelPicker.model")}
                  </label>
                  <select
                    id="schedule-field-model"
                    className="schedule-form-select"
                    value={model}
                    onChange={(event) => handleModelChange(event.target.value)}
                  >
                    <option value="">
                      {t("compare.launcher.defaultModel")}
                    </option>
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
                    {t("schedules.form.effort")}
                  </label>
                  <select
                    id="schedule-field-effort"
                    className="schedule-form-select"
                    value={effort}
                    onChange={(event) =>
                      setEffort((event.target.value || "") as Effort | "")
                    }
                  >
                    <option value="">{t("common.default")}</option>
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
                    {t("compare.launcher.approvalLabel")}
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
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!prompt.trim() || pending}
            >
              {pending
                ? t("common.saving")
                : isEditing
                  ? t("common.save")
                  : t("schedules.form.create")}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
