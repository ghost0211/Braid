import {
  BOT_LIMITS,
  type BotAvatar,
  type BotLimits,
  type BotProfile,
  type BotSaveInput,
  type BotTarget,
  type Effort,
  type ModelInfo,
  type ProviderId,
  type ProviderInfo,
  type SshHostConfig,
  type Workspace,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  Archive,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  Input,
  ProviderDot,
  Select,
  Switch,
  Textarea,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import {
  type BotActionError,
  parseBotError,
  useBotsStore,
  utf8ByteLength,
} from "../../stores/bots";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useWorkspacesStore } from "../../stores/workspaces";
import { effortLabels, providerLabel } from "../composer/options";
import { useProviderConfigsStore } from "../settings/provider-meta";
import { BotAvatarIcon } from "./BotAvatarIcon";
import {
  avatarLabelKey,
  BOT_AVATARS,
  buildHandoffInspectorPreset,
  defaultBotLimits,
  EFFORT_VALUES,
  filterCompatibleProviders,
  formatBotActionError,
  formatHostLabel,
} from "./helpers";

const DEFAULT_MODEL_SENTINEL = "__default__";
const DEFAULT_EFFORT_SENTINEL = "__default__";

export interface BotEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Profile to edit; omit or pass null to create a new Bot. */
  profile?: BotProfile | null;
  /** Whether the Bot currently has an active slot-occupying Run (restricts edit to disabling only). */
  hasActiveRun?: boolean;
  /** Optional initial preset applied automatically when creating a new Bot. */
  initialTemplate?: "handoffInspector" | null;
  /** Optional override workspaces list (defaults to useWorkspacesStore). */
  workspaces?: readonly Workspace[];
  /** Optional override providers list (defaults to useProvidersStore). */
  providers?: readonly ProviderInfo[];
  /** Optional override SSH hosts list (defaults to useSshHostsStore). */
  sshHosts?: readonly SshHostConfig[];
  /** Optional override models map (defaults to useProvidersStore.modelsByProvider). */
  modelsByProvider?: Record<ProviderId, readonly ModelInfo[] | undefined>;
  /** Called after successful create/update/archive/restore. */
  onSaved?: (profile: BotProfile) => void;
}

interface WorkerDraftRow {
  uid: string;
  key: string;
  label: string;
  provider: string;
  model: string;
  effort: Effort | "";
}

function makeWorkerDraft(target?: BotTarget, index = 0): WorkerDraftRow {
  return {
    uid: `worker-${index}-${target?.key ?? Math.random().toString(36).slice(2, 8)}`,
    key: target?.key ?? "",
    label: target?.label ?? "",
    provider: target?.provider ?? "",
    model: target?.model ?? "",
    effort: target?.effort ?? "",
  };
}

/** Create / edit / disable / archive / restore dialog for Bots. */
export function BotEditorDialog({
  open,
  onOpenChange,
  profile = null,
  hasActiveRun = false,
  initialTemplate = null,
  workspaces: workspacesProp,
  providers: providersProp,
  sshHosts: sshHostsProp,
  modelsByProvider: modelsByProviderProp,
  onSaved,
}: BotEditorDialogProps) {
  const t = useT();
  const storeWorkspaces = useWorkspacesStore((state) => state.workspaces);
  const storeProviders = useProvidersStore((state) => state.providers);
  const storeModelsByProvider = useProvidersStore(
    (state) => state.modelsByProvider,
  );
  const loadProviderModels = useProvidersStore((state) => state.loadModels);
  const storeSshHosts = useSshHostsStore((state) => state.hosts);
  const providerConfigs = useProviderConfigsStore((state) => state.configs);

  const saveBot = useBotsStore((state) => state.saveBot);
  const loadBotDetail = useBotsStore((state) => state.loadBotDetail);

  const workspaces = workspacesProp ?? storeWorkspaces;
  const providers = providersProp ?? storeProviders;
  const sshHosts = sshHostsProp ?? storeSshHosts;
  const modelsByProvider = modelsByProviderProp ?? storeModelsByProvider;

  const isEditing = Boolean(profile);
  const workspaceMissing = Boolean(profile?.workspaceMissing);
  const activeRunLocked = isEditing && hasActiveRun;

  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<BotAvatar>("bot");
  const [purpose, setPurpose] = useState("");
  const [rules, setRules] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [coordLabel, setCoordLabel] = useState("");
  const [coordProvider, setCoordProvider] = useState("");
  const [coordModel, setCoordModel] = useState("");
  const [coordEffort, setCoordEffort] = useState<Effort | "">("");
  const [workers, setWorkers] = useState<WorkerDraftRow[]>([]);
  const [maxWorkers, setMaxWorkers] = useState<number>(
    BOT_LIMITS.defaultMaxWorkers,
  );
  const [maxParallel, setMaxParallel] = useState<number>(
    BOT_LIMITS.defaultMaxParallel,
  );
  const [timeoutMinutes, setTimeoutMinutes] = useState<number>(
    BOT_LIMITS.defaultTimeoutMinutes,
  );
  const [dailySteps, setDailySteps] = useState<number>(
    BOT_LIMITS.defaultDailySteps,
  );
  const [dailyTokensText, setDailyTokensText] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [expectedRevision, setExpectedRevision] = useState<number | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<BotActionError | null>(null);
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);

  const wasOpenRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  if (open && !wasOpenRef.current) {
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
    ) {
      returnFocusRef.current = document.activeElement;
    }
  }
  wasOpenRef.current = open;

  const gitWorkspaces = useMemo(
    () => workspaces.filter((ws) => !ws.archived && ws.isGit),
    [workspaces],
  );

  const selectedWorkspace = useMemo(
    () => workspaces.find((ws) => ws.id === workspaceId) ?? null,
    [workspaces, workspaceId],
  );

  const effectiveSshHostId = isEditing
    ? (profile?.sshHostId ?? null)
    : (selectedWorkspace?.sshHostId ?? null);

  const compatibleProviders = useMemo(
    () =>
      filterCompatibleProviders(
        providers,
        effectiveSshHostId,
        sshHosts,
        providerConfigs,
      ),
    [providers, effectiveSshHostId, sshHosts, providerConfigs],
  );

  const readyCompatibleProviders = useMemo(
    () => compatibleProviders.filter((p) => p.status === "ready"),
    [compatibleProviders],
  );

  // Hydrate form state whenever dialog opens or profile updates.
  useEffect(() => {
    if (!open) return;
    setFormError(null);
    setActionError(null);
    setTemplateNotice(null);
    setSubmitting(false);

    if (profile) {
      setName(profile.name);
      setAvatar(profile.avatar);
      setPurpose(profile.purpose);
      setRules(profile.rules);
      setWorkspaceId(profile.workspaceId);
      setCoordLabel(profile.coordinator.label ?? "");
      setCoordProvider(profile.coordinator.provider);
      setCoordModel(profile.coordinator.model ?? "");
      setCoordEffort(profile.coordinator.effort ?? "");
      setWorkers(profile.workers.map((w, idx) => makeWorkerDraft(w, idx)));
      setMaxWorkers(profile.limits.maxWorkers);
      setMaxParallel(profile.limits.maxParallel);
      setTimeoutMinutes(profile.limits.timeoutMinutes);
      setDailySteps(profile.limits.dailySteps);
      setDailyTokensText(
        profile.limits.dailyTokens != null
          ? String(profile.limits.dailyTokens)
          : "",
      );
      setEnabled(profile.enabled);
      setExpectedRevision(profile.revision);
      return;
    }

    if (initialTemplate === "handoffInspector") {
      const presetResult = buildHandoffInspectorPreset({
        workspaces,
        providers,
        sshHosts,
        providerConfigs,
        t,
      });
      if (presetResult.ok) {
        const { preset } = presetResult;
        setName(preset.name);
        setAvatar(preset.avatar);
        setPurpose(preset.purpose);
        setRules(preset.rules);
        setWorkspaceId(preset.workspaceId);
        setCoordLabel(preset.coordinator.label ?? "");
        setCoordProvider(preset.coordinator.provider);
        setCoordModel(preset.coordinator.model ?? "");
        setCoordEffort(preset.coordinator.effort ?? "");
        setWorkers(preset.workers.map((w, idx) => makeWorkerDraft(w, idx)));
        setMaxWorkers(preset.limits.maxWorkers);
        setMaxParallel(preset.limits.maxParallel);
        setTimeoutMinutes(preset.limits.timeoutMinutes);
        setDailySteps(preset.limits.dailySteps);
        setDailyTokensText("");
        setEnabled(true);
        setExpectedRevision(null);
        return;
      }
      setTemplateNotice(
        presetResult.reason === "noGitWorkspace"
          ? t("bots.template.handoffInspector.noGitWorkspace")
          : t("bots.template.handoffInspector.noReadyProvider"),
      );
    }

    // Fresh create defaults
    const firstGit = gitWorkspaces[0];
    const firstCompatibleReady = firstGit
      ? filterCompatibleProviders(
          providers,
          firstGit.sshHostId,
          sshHosts,
          providerConfigs,
        ).filter((p) => p.status === "ready")
      : [];
    const defaults = defaultBotLimits();
    setName("");
    setAvatar("bot");
    setPurpose("");
    setRules("");
    setWorkspaceId(firstGit?.id ?? "");
    setCoordLabel("");
    setCoordProvider(firstCompatibleReady[0]?.id ?? "");
    setCoordModel("");
    setCoordEffort("");
    setWorkers([]);
    setMaxWorkers(defaults.maxWorkers);
    setMaxParallel(defaults.maxParallel);
    setTimeoutMinutes(defaults.timeoutMinutes);
    setDailySteps(defaults.dailySteps);
    setDailyTokensText("");
    setEnabled(true);
    setExpectedRevision(null);
  }, [
    open,
    profile,
    initialTemplate,
    workspaces,
    gitWorkspaces,
    providers,
    sshHosts,
    providerConfigs,
    t,
  ]);

  // Fetch models on demand for selected providers when using store catalog.
  useEffect(() => {
    if (!open || modelsByProviderProp) return;
    const needed = new Set<ProviderId>();
    if (coordProvider) needed.add(coordProvider);
    for (const worker of workers) {
      if (worker.provider) needed.add(worker.provider);
    }
    for (const pid of needed) {
      if (modelsByProvider[pid] === undefined) {
        void loadProviderModels(pid).catch(() => undefined);
      }
    }
  }, [
    open,
    coordProvider,
    workers,
    modelsByProvider,
    modelsByProviderProp,
    loadProviderModels,
  ]);

  function handleWorkspaceChange(nextWorkspaceId: string) {
    setWorkspaceId(nextWorkspaceId);
    const nextWs = workspaces.find((ws) => ws.id === nextWorkspaceId) ?? null;
    const nextCompatible = filterCompatibleProviders(
      providers,
      nextWs?.sshHostId ?? null,
      sshHosts,
      providerConfigs,
    );
    const compatibleIds = new Set(nextCompatible.map((p) => p.id));
    const firstReady = nextCompatible.find((p) => p.status === "ready");
    if (!compatibleIds.has(coordProvider)) {
      setCoordProvider(firstReady?.id ?? "");
      setCoordModel("");
      setCoordEffort("");
    }
    setWorkers((prev) =>
      prev.map((row) =>
        compatibleIds.has(row.provider)
          ? row
          : {
              ...row,
              provider: firstReady?.id ?? "",
              model: "",
              effort: "",
            },
      ),
    );
  }

  function handleApplyHandoffTemplate() {
    setFormError(null);
    setActionError(null);
    const result = buildHandoffInspectorPreset({
      workspaces,
      providers,
      sshHosts,
      providerConfigs,
      t,
      preferredWorkspaceId: workspaceId || null,
    });
    if (!result.ok) {
      setTemplateNotice(
        result.reason === "noGitWorkspace"
          ? t("bots.template.handoffInspector.noGitWorkspace")
          : t("bots.template.handoffInspector.noReadyProvider"),
      );
      return;
    }
    const { preset } = result;
    setTemplateNotice(null);
    setName(preset.name);
    setAvatar(preset.avatar);
    setPurpose(preset.purpose);
    setRules(preset.rules);
    setWorkspaceId(preset.workspaceId);
    setCoordLabel(preset.coordinator.label ?? "");
    setCoordProvider(preset.coordinator.provider);
    setCoordModel(preset.coordinator.model ?? "");
    setCoordEffort(preset.coordinator.effort ?? "");
    setWorkers(preset.workers.map((w, idx) => makeWorkerDraft(w, idx)));
    setMaxWorkers(preset.limits.maxWorkers);
    setMaxParallel(preset.limits.maxParallel);
    setTimeoutMinutes(preset.limits.timeoutMinutes);
    setDailySteps(preset.limits.dailySteps);
    setDailyTokensText("");
    toast(t("bots.template.handoffInspector.appliedToast"));
  }

  function handleAddWorker() {
    if (workers.length >= BOT_LIMITS.maxWorkerTargets) return;
    const defaultProvider =
      readyCompatibleProviders[workers.length % readyCompatibleProviders.length]
        ?.id ??
      readyCompatibleProviders[0]?.id ??
      "";
    const nextIndex = workers.length + 1;
    setWorkers((prev) => [
      ...prev,
      makeWorkerDraft(
        {
          key: `worker-${nextIndex}`,
          provider: defaultProvider,
        },
        nextIndex,
      ),
    ]);
  }

  function buildPayload(overrides?: {
    enabled?: boolean;
    archived?: boolean;
  }): BotSaveInput | null {
    const trimmedName = name.trim();
    const trimmedPurpose = purpose.trim();
    if (!trimmedName) {
      setFormError(t("bots.editor.validation.nameRequired"));
      return null;
    }
    if (!trimmedPurpose) {
      setFormError(t("bots.editor.validation.purposeRequired"));
      return null;
    }
    if (
      utf8ByteLength(trimmedName) > BOT_LIMITS.maxNameBytes ||
      utf8ByteLength(trimmedPurpose) > BOT_LIMITS.maxPurposeBytes ||
      utf8ByteLength(rules) > BOT_LIMITS.maxRulesBytes
    ) {
      setFormError(t("bots.editor.validation.byteLimit"));
      return null;
    }
    if (!workspaceId) {
      setFormError(t("bots.editor.validation.workspaceRequired"));
      return null;
    }
    if (!coordProvider) {
      setFormError(t("bots.editor.validation.coordinatorRequired"));
      return null;
    }

    const seenKeys = new Set<string>(["coordinator"]);
    const normalizedWorkers: BotTarget[] = [];
    for (const row of workers) {
      const k = row.key.trim();
      if (!k) {
        setFormError(t("bots.editor.validation.emptyWorkerKey"));
        return null;
      }
      if (seenKeys.has(k)) {
        setFormError(t("bots.editor.validation.duplicateKey", { key: k }));
        return null;
      }
      if (!row.provider) {
        setFormError(
          t("bots.editor.validation.emptyWorkerProvider", { key: k }),
        );
        return null;
      }
      if (utf8ByteLength(k) > BOT_LIMITS.maxTargetKeyBytes) {
        setFormError(t("bots.editor.validation.byteLimit"));
        return null;
      }
      seenKeys.add(k);
      normalizedWorkers.push({
        key: k,
        ...(row.label.trim() ? { label: row.label.trim() } : {}),
        provider: row.provider,
        ...(row.model.trim() ? { model: row.model.trim() } : {}),
        ...(row.effort ? { effort: row.effort } : {}),
      });
    }

    const parsedDailyTokens = dailyTokensText.trim()
      ? Number(dailyTokensText.trim())
      : null;

    if (
      !Number.isInteger(maxWorkers) ||
      maxWorkers < 1 ||
      maxWorkers > BOT_LIMITS.maxWorkersLimit ||
      !Number.isInteger(maxParallel) ||
      maxParallel < 1 ||
      maxParallel > BOT_LIMITS.maxParallelLimit ||
      maxParallel > maxWorkers ||
      !Number.isInteger(timeoutMinutes) ||
      timeoutMinutes < BOT_LIMITS.minTimeoutMinutes ||
      timeoutMinutes > BOT_LIMITS.maxTimeoutMinutes ||
      !Number.isInteger(dailySteps) ||
      dailySteps < BOT_LIMITS.minDailySteps ||
      dailySteps > BOT_LIMITS.maxDailySteps ||
      (parsedDailyTokens !== null &&
        (!Number.isInteger(parsedDailyTokens) ||
          parsedDailyTokens < BOT_LIMITS.minDailyTokens))
    ) {
      setFormError(t("bots.editor.validation.limitsInvalid"));
      return null;
    }

    const nextArchived = overrides?.archived ?? profile?.archived ?? false;
    const nextEnabled = nextArchived ? false : (overrides?.enabled ?? enabled);

    // When an active run exists, keep all execution config identical to existing profile so disable succeeds cleanly.
    if (activeRunLocked && profile && overrides?.enabled === false) {
      return {
        id: profile.id,
        expectedRevision: expectedRevision ?? profile.revision,
        name: profile.name,
        avatar: profile.avatar,
        purpose: profile.purpose,
        rules: profile.rules,
        workspaceId: profile.workspaceId,
        coordinator: profile.coordinator,
        workers: profile.workers,
        limits: profile.limits,
        enabled: false,
        archived: profile.archived,
      };
    }

    const limits: BotLimits = {
      maxWorkers,
      maxParallel,
      timeoutMinutes,
      dailySteps,
      dailyTokens: parsedDailyTokens,
    };

    return {
      id: profile?.id ?? null,
      expectedRevision: profile ? (expectedRevision ?? profile.revision) : null,
      name: trimmedName,
      avatar,
      purpose: trimmedPurpose,
      rules,
      workspaceId,
      coordinator: {
        key: "coordinator",
        ...(coordLabel.trim() ? { label: coordLabel.trim() } : {}),
        provider: coordProvider,
        ...(coordModel.trim() ? { model: coordModel.trim() } : {}),
        ...(coordEffort ? { effort: coordEffort } : {}),
      },
      workers: normalizedWorkers,
      limits,
      enabled: nextEnabled,
      archived: nextArchived,
    };
  }

  async function submitPayload(
    payload: BotSaveInput,
    toastMessage: string,
  ): Promise<void> {
    if (submitting) return;
    setSubmitting(true);
    setFormError(null);
    setActionError(null);
    try {
      const saved = await saveBot(payload);
      toast(toastMessage);
      onSaved?.(saved);
      onOpenChange(false);
    } catch (error) {
      const parsed = parseBotError(error);
      setActionError(parsed);
      setFormError(formatBotActionError(parsed, t));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    const payload = buildPayload();
    if (!payload) return;
    await submitPayload(
      payload,
      isEditing
        ? t("bots.editor.savedToast")
        : t("bots.editor.createdToast", { name: payload.name }),
    );
  }

  async function handleArchiveOrRestore(nextArchived: boolean) {
    if (!profile) return;
    const payload: BotSaveInput = {
      id: profile.id,
      expectedRevision: expectedRevision ?? profile.revision,
      name: profile.name,
      avatar: profile.avatar,
      purpose: profile.purpose,
      rules: profile.rules,
      workspaceId: profile.workspaceId,
      coordinator: profile.coordinator,
      workers: profile.workers,
      limits: profile.limits,
      enabled: !nextArchived,
      archived: nextArchived,
    };
    await submitPayload(
      payload,
      nextArchived
        ? t("bots.settings.archivedToast")
        : t("bots.settings.restoredToast"),
    );
  }

  async function handleReloadLatest() {
    if (!profile) return;
    try {
      const latest = await loadBotDetail(profile.id);
      if (latest) {
        setName(latest.name);
        setAvatar(latest.avatar);
        setPurpose(latest.purpose);
        setRules(latest.rules);
        setCoordLabel(latest.coordinator.label ?? "");
        setCoordProvider(latest.coordinator.provider);
        setCoordModel(latest.coordinator.model ?? "");
        setCoordEffort(latest.coordinator.effort ?? "");
        setWorkers(latest.workers.map((w, idx) => makeWorkerDraft(w, idx)));
        setMaxWorkers(latest.limits.maxWorkers);
        setMaxParallel(latest.limits.maxParallel);
        setTimeoutMinutes(latest.limits.timeoutMinutes);
        setDailySteps(latest.limits.dailySteps);
        setDailyTokensText(
          latest.limits.dailyTokens != null
            ? String(latest.limits.dailyTokens)
            : "",
        );
        setEnabled(latest.enabled);
        setExpectedRevision(latest.revision);
        setFormError(null);
        setActionError(null);
      }
    } catch (error) {
      setFormError(formatBotActionError(parseBotError(error), t));
    }
  }

  const providerOptions = useMemo(() => {
    const opts = compatibleProviders.map((provider) => ({
      value: provider.id,
      label:
        provider.status === "ready"
          ? providerLabel(provider)
          : `${providerLabel(provider)} (${t("status.provider.unavailable")})`,
    }));
    // Preserve saved provider if currently absent from detected list.
    const existingIds = new Set(opts.map((o) => o.value));
    const ensure = (pid: string) => {
      if (pid && !existingIds.has(pid)) {
        existingIds.add(pid);
        opts.push({
          value: pid,
          label: `${pid} (${t("status.provider.unavailable")})`,
        });
      }
    };
    ensure(coordProvider);
    for (const w of workers) ensure(w.provider);
    return opts;
  }, [compatibleProviders, coordProvider, workers, t]);

  const coordModels = coordProvider
    ? (modelsByProvider[coordProvider] ?? [])
    : [];
  const coordModelOptions = useMemo(() => {
    const opts = [
      { value: DEFAULT_MODEL_SENTINEL, label: t("bots.editor.modelDefault") },
      ...coordModels.map((m) => ({ value: m.id, label: m.displayName })),
    ];
    if (coordModel && !opts.some((o) => o.value === coordModel)) {
      opts.push({ value: coordModel, label: coordModel });
    }
    return opts;
  }, [coordModels, coordModel, t]);

  const effortOptions = useMemo(
    () => [
      { value: DEFAULT_EFFORT_SENTINEL, label: t("bots.editor.effortDefault") },
      ...EFFORT_VALUES.map((eff) => ({
        value: eff,
        label: effortLabels[eff],
      })),
    ],
    [t],
  );

  const workspaceOptions = useMemo(
    () =>
      gitWorkspaces.map((ws) => ({
        value: ws.id,
        label: `${ws.name} (${formatHostLabel(ws.sshHostId, t)})`,
      })),
    [gitWorkspaces, t],
  );

  const fieldsDisabled = submitting || workspaceMissing || activeRunLocked;
  const nameBytes = utf8ByteLength(name);
  const purposeBytes = utf8ByteLength(purpose);
  const rulesBytes = utf8ByteLength(rules);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content
        size="lg"
        className="bots-editor-dialog"
        onCloseAutoFocus={(event) => {
          const target = returnFocusRef.current;
          returnFocusRef.current = null;
          if (target?.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <Dialog.Title>
          {isEditing
            ? t("bots.editor.editTitle", { name: profile?.name ?? "" })
            : t("bots.editor.createTitle")}
        </Dialog.Title>
        <Dialog.Description>{t("bots.editor.description")}</Dialog.Description>

        {!isEditing && (
          <div className="bots-editor-template-bar">
            <div className="bots-editor-template-info">
              <Sparkles size={14} aria-hidden="true" />
              <span>{t("bots.editor.templateHint")}</span>
            </div>
            <Button
              type="button"
              onClick={handleApplyHandoffTemplate}
              disabled={submitting}
            >
              <Sparkles size={13} aria-hidden="true" />
              <span>{t("bots.template.handoffInspector.button")}</span>
            </Button>
          </div>
        )}

        {templateNotice && (
          <div className="bots-banner" data-tone="warning" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{templateNotice}</span>
          </div>
        )}

        {workspaceMissing && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("bots.editor.workspaceMissingNotice")}</span>
          </div>
        )}

        {activeRunLocked && (
          <div className="bots-banner" data-tone="warning" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t("bots.editor.activeRunGuard")}</span>
          </div>
        )}

        {formError && (
          <div className="bots-banner" data-tone="danger" role="alert">
            <ShieldAlert size={14} aria-hidden="true" />
            <div className="bots-banner-body">
              <span>{formError}</span>
              {actionError?.reasonCode === "revisionMismatch" && isEditing && (
                <Button
                  type="button"
                  variant="default"
                  onClick={() => void handleReloadLatest()}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>{t("bots.editor.reloadProfile")}</span>
                </Button>
              )}
            </div>
          </div>
        )}

        <form className="bots-editor-form" onSubmit={handleSubmit}>
          <div className="bots-editor-grid">
            <div className="bots-field">
              <div className="bots-field-head">
                <label htmlFor="bot-editor-name">
                  {t("bots.editor.nameLabel")}
                </label>
                <span
                  className="bots-byte-count"
                  data-over={nameBytes > BOT_LIMITS.maxNameBytes || undefined}
                >
                  {t("bots.editor.bytesCount", {
                    used: nameBytes,
                    max: BOT_LIMITS.maxNameBytes,
                  })}
                </span>
              </div>
              <Input
                id="bot-editor-name"
                value={name}
                disabled={fieldsDisabled}
                placeholder={t("bots.editor.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <fieldset className="bots-field bots-fieldset-reset">
              <legend className="bots-field-label">
                {t("bots.editor.avatarLabel")}
              </legend>
              <div className="bots-avatar-picker">
                {BOT_AVATARS.map((item) => {
                  const selected = avatar === item;
                  return (
                    <button
                      key={item}
                      type="button"
                      aria-pressed={selected}
                      aria-label={t(avatarLabelKey(item))}
                      className="bots-avatar-option"
                      data-selected={selected || undefined}
                      disabled={fieldsDisabled}
                      onClick={() => setAvatar(item)}
                    >
                      <BotAvatarIcon avatar={item} size={15} />
                    </button>
                  );
                })}
              </div>
            </fieldset>
          </div>

          <div className="bots-field">
            <label htmlFor="bot-editor-workspace">
              {t("bots.editor.workspaceLabel")}
            </label>
            {isEditing ? (
              <div className="bots-workspace-locked">
                <span className="bots-workspace-locked-name">
                  {profile?.workspaceName ?? profile?.workspaceId} (
                  {formatHostLabel(profile?.sshHostId, t)})
                </span>
                <p className="bots-field-hint">
                  {t("bots.editor.workspaceLockedHint")}
                </p>
              </div>
            ) : workspaceOptions.length > 0 ? (
              <>
                <Select
                  id="bot-editor-workspace"
                  label={t("bots.editor.workspaceLabel")}
                  value={workspaceId}
                  onValueChange={handleWorkspaceChange}
                  options={workspaceOptions}
                  placeholder={t("bots.editor.workspacePlaceholder")}
                  disabled={fieldsDisabled}
                />
                <p className="bots-field-hint">
                  {t("bots.editor.workspaceGitOnlyHint")}
                </p>
              </>
            ) : (
              <p className="bots-field-hint" role="status">
                {t("bots.editor.workspaceNoneGit")}
              </p>
            )}
          </div>

          <div className="bots-field">
            <div className="bots-field-head">
              <label htmlFor="bot-editor-purpose">
                {t("bots.editor.purposeLabel")}
              </label>
              <span
                className="bots-byte-count"
                data-over={
                  purposeBytes > BOT_LIMITS.maxPurposeBytes || undefined
                }
              >
                {t("bots.editor.bytesCount", {
                  used: purposeBytes,
                  max: BOT_LIMITS.maxPurposeBytes,
                })}
              </span>
            </div>
            <Textarea
              id="bot-editor-purpose"
              rows={2}
              value={purpose}
              disabled={fieldsDisabled}
              placeholder={t("bots.editor.purposePlaceholder")}
              onChange={(e) => setPurpose(e.target.value)}
            />
          </div>

          <div className="bots-field">
            <div className="bots-field-head">
              <label htmlFor="bot-editor-rules">
                {t("bots.editor.rulesLabel")}
              </label>
              <span
                className="bots-byte-count"
                data-over={rulesBytes > BOT_LIMITS.maxRulesBytes || undefined}
              >
                {t("bots.editor.bytesCount", {
                  used: rulesBytes,
                  max: BOT_LIMITS.maxRulesBytes,
                })}
              </span>
            </div>
            <Textarea
              id="bot-editor-rules"
              rows={3}
              value={rules}
              disabled={fieldsDisabled}
              placeholder={t("bots.editor.rulesPlaceholder")}
              onChange={(e) => setRules(e.target.value)}
            />
          </div>

          {/* Coordinator Section */}
          <fieldset className="bots-editor-section">
            <legend>{t("bots.editor.coordinatorSection")}</legend>
            {compatibleProviders.length === 0 ? (
              <p className="bots-field-hint">
                {t("bots.editor.noCompatibleProviders")}
              </p>
            ) : (
              <div className="bots-target-grid">
                <div className="bots-field">
                  <label htmlFor="bot-coord-provider">
                    {t("bots.editor.providerLabel")}
                  </label>
                  <Select
                    id="bot-coord-provider"
                    label={t("bots.editor.providerLabel")}
                    value={coordProvider}
                    onValueChange={(value) => {
                      setCoordProvider(value);
                      setCoordModel("");
                    }}
                    options={providerOptions}
                    placeholder={t("bots.editor.providerPlaceholder")}
                    disabled={fieldsDisabled}
                  />
                </div>
                <div className="bots-field">
                  <label htmlFor="bot-coord-model">
                    {t("bots.editor.modelLabel")}
                  </label>
                  <Select
                    id="bot-coord-model"
                    label={t("bots.editor.modelLabel")}
                    value={coordModel || DEFAULT_MODEL_SENTINEL}
                    onValueChange={(value) =>
                      setCoordModel(
                        value === DEFAULT_MODEL_SENTINEL ? "" : value,
                      )
                    }
                    options={coordModelOptions}
                    disabled={fieldsDisabled || !coordProvider}
                  />
                </div>
                <div className="bots-field">
                  <label htmlFor="bot-coord-effort">
                    {t("bots.editor.effortLabel")}
                  </label>
                  <Select
                    id="bot-coord-effort"
                    label={t("bots.editor.effortLabel")}
                    value={coordEffort || DEFAULT_EFFORT_SENTINEL}
                    onValueChange={(value) =>
                      setCoordEffort(
                        value === DEFAULT_EFFORT_SENTINEL
                          ? ""
                          : (value as Effort),
                      )
                    }
                    options={effortOptions}
                    disabled={fieldsDisabled}
                  />
                </div>
                <div className="bots-field">
                  <label htmlFor="bot-coord-label">
                    {t("bots.editor.targetLabelLabel")}
                  </label>
                  <Input
                    id="bot-coord-label"
                    value={coordLabel}
                    disabled={fieldsDisabled}
                    placeholder={t("bots.editor.targetLabelPlaceholder")}
                    onChange={(e) => setCoordLabel(e.target.value)}
                  />
                </div>
              </div>
            )}
          </fieldset>

          {/* Workers Whitelist Section */}
          <fieldset className="bots-editor-section">
            <legend>{t("bots.editor.workersSection")}</legend>
            <div className="bots-workers-header">
              <span className="bots-field-hint">
                {workers.length === 0
                  ? t("bots.editor.workersEmpty")
                  : t("bots.list.workersCount", { count: workers.length })}
              </span>
              <Button
                type="button"
                disabled={
                  fieldsDisabled ||
                  workers.length >= BOT_LIMITS.maxWorkerTargets ||
                  providerOptions.length === 0
                }
                onClick={handleAddWorker}
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t("bots.editor.addWorker")}</span>
              </Button>
            </div>

            {workers.map((row, idx) => {
              const rowModels = row.provider
                ? (modelsByProvider[row.provider] ?? [])
                : [];
              const rowModelOptions = [
                {
                  value: DEFAULT_MODEL_SENTINEL,
                  label: t("bots.editor.modelDefault"),
                },
                ...rowModels.map((m) => ({
                  value: m.id,
                  label: m.displayName,
                })),
              ];
              if (
                row.model &&
                !rowModelOptions.some((o) => o.value === row.model)
              ) {
                rowModelOptions.push({ value: row.model, label: row.model });
              }

              return (
                <div key={row.uid} className="bots-worker-row">
                  <div className="bots-worker-row-head">
                    <span className="bots-worker-row-title">
                      {row.provider && <ProviderDot provider={row.provider} />}
                      <span>#{idx + 1}</span>
                    </span>
                    <IconButton
                      label={t("bots.editor.removeWorkerAria", {
                        key: row.key || `#${idx + 1}`,
                      })}
                      disabled={fieldsDisabled}
                      onClick={() =>
                        setWorkers((prev) =>
                          prev.filter((item) => item.uid !== row.uid),
                        )
                      }
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </IconButton>
                  </div>
                  <div className="bots-target-grid">
                    <div className="bots-field">
                      <label htmlFor={`bot-worker-key-${row.uid}`}>
                        {t("bots.editor.targetKeyLabel")}
                      </label>
                      <Input
                        id={`bot-worker-key-${row.uid}`}
                        value={row.key}
                        disabled={fieldsDisabled}
                        placeholder={t("bots.editor.targetKeyPlaceholder")}
                        onChange={(e) =>
                          setWorkers((prev) =>
                            prev.map((item) =>
                              item.uid === row.uid
                                ? { ...item, key: e.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                    </div>
                    <div className="bots-field">
                      <label htmlFor={`bot-worker-label-${row.uid}`}>
                        {t("bots.editor.targetLabelLabel")}
                      </label>
                      <Input
                        id={`bot-worker-label-${row.uid}`}
                        value={row.label}
                        disabled={fieldsDisabled}
                        placeholder={t("bots.editor.targetLabelPlaceholder")}
                        onChange={(e) =>
                          setWorkers((prev) =>
                            prev.map((item) =>
                              item.uid === row.uid
                                ? { ...item, label: e.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                    </div>
                    <div className="bots-field">
                      <label htmlFor={`bot-worker-provider-${row.uid}`}>
                        {t("bots.editor.providerLabel")}
                      </label>
                      <Select
                        id={`bot-worker-provider-${row.uid}`}
                        label={t("bots.editor.providerLabel")}
                        value={row.provider}
                        onValueChange={(value) =>
                          setWorkers((prev) =>
                            prev.map((item) =>
                              item.uid === row.uid
                                ? { ...item, provider: value, model: "" }
                                : item,
                            ),
                          )
                        }
                        options={providerOptions}
                        placeholder={t("bots.editor.providerPlaceholder")}
                        disabled={fieldsDisabled}
                      />
                    </div>
                    <div className="bots-field">
                      <label htmlFor={`bot-worker-model-${row.uid}`}>
                        {t("bots.editor.modelLabel")}
                      </label>
                      <Select
                        id={`bot-worker-model-${row.uid}`}
                        label={t("bots.editor.modelLabel")}
                        value={row.model || DEFAULT_MODEL_SENTINEL}
                        onValueChange={(value) =>
                          setWorkers((prev) =>
                            prev.map((item) =>
                              item.uid === row.uid
                                ? {
                                    ...item,
                                    model:
                                      value === DEFAULT_MODEL_SENTINEL
                                        ? ""
                                        : value,
                                  }
                                : item,
                            ),
                          )
                        }
                        options={rowModelOptions}
                        disabled={fieldsDisabled || !row.provider}
                      />
                    </div>
                    <div className="bots-field">
                      <label htmlFor={`bot-worker-effort-${row.uid}`}>
                        {t("bots.editor.effortLabel")}
                      </label>
                      <Select
                        id={`bot-worker-effort-${row.uid}`}
                        label={t("bots.editor.effortLabel")}
                        value={row.effort || DEFAULT_EFFORT_SENTINEL}
                        onValueChange={(value) =>
                          setWorkers((prev) =>
                            prev.map((item) =>
                              item.uid === row.uid
                                ? {
                                    ...item,
                                    effort:
                                      value === DEFAULT_EFFORT_SENTINEL
                                        ? ""
                                        : (value as Effort),
                                  }
                                : item,
                            ),
                          )
                        }
                        options={effortOptions}
                        disabled={fieldsDisabled}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </fieldset>

          {/* Limits Section */}
          <fieldset className="bots-editor-section">
            <legend>{t("bots.editor.limitsSection")}</legend>
            <div className="bots-limits-grid">
              <div className="bots-field">
                <label htmlFor="bot-limit-max-workers">
                  {t("bots.editor.maxWorkersLabel", {
                    max: BOT_LIMITS.maxWorkersLimit,
                  })}
                </label>
                <Input
                  id="bot-limit-max-workers"
                  type="number"
                  min={1}
                  max={BOT_LIMITS.maxWorkersLimit}
                  value={maxWorkers}
                  disabled={fieldsDisabled}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setMaxWorkers(next);
                    if (next > 0 && maxParallel > next) {
                      setMaxParallel(next);
                    }
                  }}
                />
              </div>
              <div className="bots-field">
                <label htmlFor="bot-limit-max-parallel">
                  {t("bots.editor.maxParallelLabel", {
                    max: Math.min(maxWorkers || 1, BOT_LIMITS.maxParallelLimit),
                  })}
                </label>
                <Input
                  id="bot-limit-max-parallel"
                  type="number"
                  min={1}
                  max={Math.min(maxWorkers || 1, BOT_LIMITS.maxParallelLimit)}
                  value={maxParallel}
                  disabled={fieldsDisabled}
                  onChange={(e) => setMaxParallel(Number(e.target.value))}
                />
              </div>
              <div className="bots-field">
                <label htmlFor="bot-limit-timeout">
                  {t("bots.editor.timeoutMinutesLabel", {
                    min: BOT_LIMITS.minTimeoutMinutes,
                    max: BOT_LIMITS.maxTimeoutMinutes,
                  })}
                </label>
                <Input
                  id="bot-limit-timeout"
                  type="number"
                  min={BOT_LIMITS.minTimeoutMinutes}
                  max={BOT_LIMITS.maxTimeoutMinutes}
                  value={timeoutMinutes}
                  disabled={fieldsDisabled}
                  onChange={(e) => setTimeoutMinutes(Number(e.target.value))}
                />
              </div>
              <div className="bots-field">
                <label htmlFor="bot-limit-daily-steps">
                  {t("bots.editor.dailyStepsLabel", {
                    min: BOT_LIMITS.minDailySteps,
                    max: BOT_LIMITS.maxDailySteps,
                  })}
                </label>
                <Input
                  id="bot-limit-daily-steps"
                  type="number"
                  min={BOT_LIMITS.minDailySteps}
                  max={BOT_LIMITS.maxDailySteps}
                  value={dailySteps}
                  disabled={fieldsDisabled}
                  onChange={(e) => setDailySteps(Number(e.target.value))}
                />
              </div>
              <div className="bots-field bots-field--full">
                <label htmlFor="bot-limit-daily-tokens">
                  {t("bots.editor.dailyTokensLabel")}
                </label>
                <Input
                  id="bot-limit-daily-tokens"
                  type="number"
                  min={BOT_LIMITS.minDailyTokens}
                  value={dailyTokensText}
                  disabled={fieldsDisabled}
                  placeholder={t("bots.editor.dailyTokensPlaceholder")}
                  onChange={(e) => setDailyTokensText(e.target.value)}
                />
                <p className="bots-field-hint">
                  {t("bots.editor.dailyTokensHint")}
                </p>
              </div>
            </div>
          </fieldset>

          {/* Lifecycle controls when editing */}
          {isEditing && profile && (
            <fieldset className="bots-editor-section">
              <legend>{t("bots.editor.lifecycleSection")}</legend>
              <div className="bots-lifecycle-row">
                <div className="bots-switch-line">
                  <Switch
                    id="bot-editor-enabled"
                    checked={enabled}
                    disabled={
                      submitting ||
                      workspaceMissing ||
                      profile.archived ||
                      (activeRunLocked && !enabled)
                    }
                    onCheckedChange={(checked) => setEnabled(checked)}
                  />
                  <label htmlFor="bot-editor-enabled">
                    {t("bots.editor.enabledLabel")}
                  </label>
                </div>
                <div className="bots-lifecycle-actions">
                  {profile.archived ? (
                    <Button
                      type="button"
                      disabled={submitting || workspaceMissing}
                      onClick={() => void handleArchiveOrRestore(false)}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                      <span>{t("bots.editor.restoreButton")}</span>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="danger"
                      disabled={submitting || activeRunLocked}
                      onClick={() => void handleArchiveOrRestore(true)}
                    >
                      <Archive size={13} aria-hidden="true" />
                      <span>{t("bots.editor.archiveButton")}</span>
                    </Button>
                  )}
                </div>
              </div>
            </fieldset>
          )}

          <p className="bots-risk-note">{t("bots.editor.riskNotice")}</p>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            {activeRunLocked && enabled === false ? (
              <Button
                type="button"
                variant="danger"
                disabled={submitting}
                onClick={() => {
                  const payload = buildPayload({ enabled: false });
                  if (payload) {
                    void submitPayload(
                      payload,
                      t("bots.settings.disabledToast"),
                    );
                  }
                }}
              >
                {submitting
                  ? t("common.saving")
                  : t("bots.settings.disableButton")}
              </Button>
            ) : (
              <Button type="submit" variant="primary" disabled={fieldsDisabled}>
                {submitting ? t("common.saving") : t("common.save")}
              </Button>
            )}
          </DialogFooter>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
