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
  DialogFooter,
  IconButton,
  Input,
  Select,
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
import {
  parseRemoteProviderId,
  useProviderConfigsStore,
} from "../settings/provider-meta";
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

const FREE_WORKSPACE_VALUE = "__free__";
const AUTO_PROVIDER_VALUE = "__auto__";
const DEFAULT_MODEL_VALUE = "__default__";
const DEFAULT_EFFORT_VALUE = "__default__";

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

  const enabledHostIds = useMemo(
    () => new Set(hosts.filter((host) => host.enabled).map((host) => host.id)),
    [hosts],
  );

  const compatibleProviders = useMemo(
    () =>
      allProviders.filter(({ id, status }) => {
        if (providerConfigs[id]?.enabled === false) return false;
        if (sshHostId) {
          return (
            Boolean(sshHost?.enabled) &&
            status === "ready" &&
            id.startsWith(`ssh:${sshHostId}:`)
          );
        }
        if (selectedWorkspace) {
          return !id.startsWith("ssh:");
        }
        const remote = parseRemoteProviderId(id);
        return remote
          ? status === "ready" && enabledHostIds.has(remote.hostId)
          : true;
      }),
    [
      allProviders,
      selectedWorkspace,
      sshHostId,
      sshHost,
      enabledHostIds,
      providerConfigs,
    ],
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
    return (
      preferred ??
      ready.find((item) => !item.id.startsWith("ssh:"))?.id ??
      ready[0]?.id ??
      compatibleProviders[0]?.id
    );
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

  const workspaceSelectOptions = useMemo(
    () => [
      {
        value: FREE_WORKSPACE_VALUE,
        label: t("schedules.form.freeChatOption"),
      },
      ...activeWorkspaces.map((ws) => {
        const hostName = ws.sshHostId
          ? (hosts.find((h) => h.id === ws.sshHostId)?.name ?? ws.sshHostId)
          : null;
        return {
          value: ws.id,
          label: hostName ? `${ws.name} (SSH · ${hostName})` : ws.name,
        };
      }),
    ],
    [activeWorkspaces, hosts, t],
  );

  const repeatSelectOptions = useMemo(() => {
    void t;
    return repeatKindOptions.map((option) => ({
      value: option.value,
      label: option.label,
    }));
  }, [t]);

  const notifySelectOptions = useMemo(() => {
    void t;
    return notifyModeOptions.map((option) => ({
      value: option.value,
      label: option.label,
    }));
  }, [t]);

  const providerSelectOptions = useMemo(
    () => [
      {
        value: AUTO_PROVIDER_VALUE,
        label: t("schedules.form.autoDefault"),
      },
      ...compatibleProviders.map((item) => ({
        value: item.id,
        label: `${providerLabel(item)}${
          item.status !== "ready" ? t("schedules.form.notReadySuffix") : ""
        }`,
      })),
    ],
    [compatibleProviders, t],
  );

  const modelSelectOptions = useMemo(
    () => [
      {
        value: DEFAULT_MODEL_VALUE,
        label: t("compare.launcher.defaultModel"),
      },
      ...models.map((item) => ({
        value: item.id,
        label: item.displayName,
      })),
    ],
    [models, t],
  );

  const effortSelectOptions = useMemo(
    () => [
      { value: DEFAULT_EFFORT_VALUE, label: t("common.default") },
      ...availableEfforts.map((level) => ({
        value: level,
        label: effortLabels[level],
      })),
    ],
    [availableEfforts, t],
  );

  const approvalSelectOptions = useMemo(() => {
    void t;
    return scheduleApprovalOptions.map((option) => ({
      value: option.value,
      label: option.label,
    }));
  }, [t]);

  const resolvedWorkspaceValue =
    workspaceId && activeWorkspaces.some((ws) => ws.id === workspaceId)
      ? workspaceId
      : FREE_WORKSPACE_VALUE;
  const resolvedProviderValue =
    provider && compatibleProviders.some((item) => item.id === provider)
      ? provider
      : AUTO_PROVIDER_VALUE;
  const resolvedModelValue =
    model && models.some((item) => item.id === model)
      ? model
      : DEFAULT_MODEL_VALUE;
  const resolvedEffortValue =
    effort && availableEfforts.includes(effort) ? effort : DEFAULT_EFFORT_VALUE;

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
        size="md"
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
                <Select
                  id="schedule-field-workspace"
                  className="schedule-form-select"
                  label={t("sidebar.projects")}
                  value={resolvedWorkspaceValue}
                  options={workspaceSelectOptions}
                  onValueChange={(value) =>
                    handleWorkspaceChange(
                      value === FREE_WORKSPACE_VALUE ? "" : value,
                    )
                  }
                />
              </div>

              <div className="schedule-form-row">
                <label
                  htmlFor="schedule-field-repeat"
                  className="schedule-form-label"
                >
                  <span>{t("schedules.form.repeat")}</span>
                </label>
                <Select
                  id="schedule-field-repeat"
                  className="schedule-form-select"
                  label={t("schedules.form.repeat")}
                  value={repeatKind}
                  options={repeatSelectOptions}
                  onValueChange={(value) =>
                    setRepeatKind(value as ScheduleRepeatKind)
                  }
                />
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
                  <Select
                    id="schedule-field-notify"
                    className="schedule-form-select"
                    label={t("schedules.form.notify")}
                    value={notifyMode}
                    options={notifySelectOptions}
                    onValueChange={(value) =>
                      setNotifyMode(value as ScheduleNotifyMode)
                    }
                  />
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
                  <Select
                    id="schedule-field-provider"
                    className="schedule-form-select"
                    label="Agent / Provider"
                    value={resolvedProviderValue}
                    options={providerSelectOptions}
                    onValueChange={(value) =>
                      handleProviderChange(
                        value === AUTO_PROVIDER_VALUE ? "" : value,
                      )
                    }
                  />
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-model"
                    className="schedule-form-label"
                  >
                    {t("composer.modelPicker.model")}
                  </label>
                  <Select
                    id="schedule-field-model"
                    className="schedule-form-select"
                    label={t("composer.modelPicker.model")}
                    value={resolvedModelValue}
                    options={modelSelectOptions}
                    onValueChange={(value) =>
                      handleModelChange(
                        value === DEFAULT_MODEL_VALUE ? "" : value,
                      )
                    }
                  />
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-effort"
                    className="schedule-form-label"
                  >
                    {t("schedules.form.effort")}
                  </label>
                  <Select
                    id="schedule-field-effort"
                    className="schedule-form-select"
                    label={t("schedules.form.effort")}
                    value={resolvedEffortValue}
                    options={effortSelectOptions}
                    onValueChange={(value) =>
                      setEffort(
                        value === DEFAULT_EFFORT_VALUE ? "" : (value as Effort),
                      )
                    }
                  />
                </div>

                <div className="schedule-capsule-row">
                  <label
                    htmlFor="schedule-field-approval"
                    className="schedule-form-label"
                  >
                    {t("compare.launcher.approvalLabel")}
                  </label>
                  <Select
                    id="schedule-field-approval"
                    className="schedule-form-select"
                    label={t("compare.launcher.approvalLabel")}
                    value={approvalPolicy}
                    options={approvalSelectOptions}
                    onValueChange={(value) =>
                      setApprovalPolicy(value as ApprovalPolicy)
                    }
                  />
                </div>
              </div>
            )}

            {error && (
              <p className="schedule-form-error" role="alert">
                {error}
              </p>
            )}
          </div>

          <DialogFooter className="schedule-dialog-footer">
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
          </DialogFooter>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
