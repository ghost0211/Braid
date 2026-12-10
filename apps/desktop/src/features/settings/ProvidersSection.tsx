import type {
  ModelInfo,
  ProviderInfo,
  ProviderStatus,
  SshHostConfig,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  MinusCircle,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  Input,
  ProviderDot,
  Switch,
  Textarea,
  toast,
} from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { CustomAcpSection } from "./CustomAcpSection";
import {
  copyTextToClipboard,
  defaultProviderConfig,
  getProviderLoginCommand,
  getProviderStatusHint,
  isCustomAcpProviderId,
  isValidRemoteCommand,
  type ProviderEnvEntry,
  type ProviderProcessMode,
  parseRemoteProviderId,
  providerStatusLabels,
  setMockProviderStatus,
  useProviderConfigsStore,
} from "./provider-meta";
import { SshHostsSection } from "./SshHostsSection";

const mockStatusChoices: readonly {
  status: Exclude<ProviderStatus, "checking">;
  labelKey: MessageKey;
}[] = [
  { status: "ready", labelKey: "status.provider.ready" },
  { status: "notLoggedIn", labelKey: "status.provider.notLoggedIn" },
  { status: "notInstalled", labelKey: "status.provider.notInstalled" },
  { status: "error", labelKey: "status.provider.error" },
];

const processModeOptions: readonly {
  value: ProviderProcessMode;
  labelKey: MessageKey;
  descKey: MessageKey;
}[] = [
  {
    value: "shared",
    labelKey: "settings.providers.processModeShared",
    descKey: "settings.providers.processModeSharedDesc",
  },
  {
    value: "perTask",
    labelKey: "settings.providers.processModePerTask",
    descKey: "settings.providers.processModePerTaskDesc",
  },
];

function ProviderStatusBadge({
  status,
  disabledLabel,
}: {
  status: ProviderStatus | "disabled";
  disabledLabel?: string;
}) {
  const t = useT();
  const Icon =
    status === "disabled"
      ? MinusCircle
      : status === "ready"
        ? CheckCircle2
        : status === "notLoggedIn"
          ? AlertTriangle
          : status === "notInstalled"
            ? XCircle
            : status === "checking"
              ? Loader2
              : AlertCircle;

  return (
    <span className="provider-status-badge" data-status={status}>
      <Icon
        size={13}
        aria-hidden="true"
        className={status === "checking" ? "settings-spin" : undefined}
      />
      <span>
        {status === "disabled"
          ? (disabledLabel ?? t("status.provider.disabled"))
          : providerStatusLabels[status]}
      </span>
    </span>
  );
}

export interface ProviderCardProps {
  provider: ProviderInfo;
  models: readonly ModelInfo[] | null;
  modelsLoading?: boolean;
  modelsFailed?: boolean;
  probing: boolean;
  onProbe: (providerId: string) => Promise<void>;
  onLoadModels?: (
    providerId: string,
    refresh?: boolean,
  ) => Promise<ModelInfo[]>;
  /** For remote SSH cards, reflects whether the parent SSH host master switch is enabled. */
  hostEnabled?: boolean;
  /** Parent SSH host settings for remote login guidance and fallback command display. */
  sshHost?: SshHostConfig;
  /** Visual variant for nested remote agent cards inside an SSH host group. */
  nested?: boolean;
  customAcp?: {
    command: string;
    locationBadge?: ReactNode;
    actions: ReactNode;
  };
}

export function ProviderCard({
  provider,
  models,
  modelsLoading = false,
  modelsFailed = false,
  probing,
  onProbe,
  onLoadModels,
  hostEnabled = true,
  sshHost,
  nested = false,
  customAcp,
}: ProviderCardProps) {
  const t = useT();
  const config = useProviderConfigsStore(
    (state) => state.configs[provider.id] ?? defaultProviderConfig,
  );
  const configLoaded = useProviderConfigsStore(
    (state) => state.loaded[provider.id] ?? false,
  );
  const updateConfig = useProviderConfigsStore((state) => state.updateConfig);
  const updateInfo = useProvidersStore(
    (state) => state.updatesByProvider[provider.id],
  );
  const checkingUpdate = useProvidersStore(
    (state) => state.checkingUpdates[provider.id],
  );
  const updating = useProvidersStore(
    (state) => state.updatingProviders[provider.id],
  );

  const [savingEnabled, setSavingEnabled] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [executableDraft, setExecutableDraft] = useState(
    config.executable ?? "",
  );
  const [argsDraft, setArgsDraft] = useState(config.extraArgs.join("\n"));
  const [envRows, setEnvRows] = useState<
    Array<ProviderEnvEntry & { rowId: string }>
  >(() =>
    config.env.map((entry, index) => ({
      ...entry,
      rowId: `${provider.id}-env-${index}`,
    })),
  );
  const [nextRowSeq, setNextRowSeq] = useState(config.env.length);

  useEffect(() => {
    if (!configLoaded) return;
    const loadedConfig = useProviderConfigsStore
      .getState()
      .getConfig(provider.id);
    setExecutableDraft(loadedConfig.executable ?? "");
    setArgsDraft(loadedConfig.extraArgs.join("\n"));
    setEnvRows(
      loadedConfig.env.map((entry, index) => ({
        ...entry,
        rowId: `${provider.id}-env-${index}`,
      })),
    );
    setNextRowSeq(loadedConfig.env.length);
  }, [configLoaded, provider.id]);

  useEffect(() => {
    setExecutableDraft(config.executable ?? "");
  }, [config.executable]);

  const remote = parseRemoteProviderId(provider.id);
  const isRemote = remote !== null;
  const effectiveEnabled = hostEnabled && config.enabled;
  const disabledLabel = !hostEnabled
    ? t("status.provider.hostDisabled")
    : t("status.provider.disabled");
  const effectiveStatus = !effectiveEnabled
    ? "disabled"
    : probing || savingEnabled
      ? "checking"
      : provider.status;
  const name = provider.displayName || provider.id;
  const latest =
    effectiveEnabled &&
    provider.status !== "notInstalled" &&
    updateInfo?.status === "updateAvailable" &&
    updateInfo.currentVersion === provider.version &&
    updateInfo.canAutoUpdate
      ? updateInfo.latestVersion
      : null;
  const loginCommand = getProviderLoginCommand(provider, sshHost);
  const statusHint =
    effectiveEnabled && effectiveStatus !== "checking"
      ? getProviderStatusHint(provider)
      : null;
  const hostCommandFallback =
    remote && !remote.isCustomAcp
      ? remote.kind === "agy"
        ? sshHost?.agyCommand
        : remote.kind === "opencode"
          ? sshHost?.opencodeCommand
          : remote.kind === "pi"
            ? sshHost?.piCommand
            : sshHost?.codexCommand
      : null;
  const displayExecutable =
    config.executable ??
    hostCommandFallback ??
    provider.executable ??
    (remote && !remote.isCustomAcp ? remote.kind : t("common.notDetected"));
  const remoteCommandInvalid =
    isRemote &&
    executableDraft.trim().length > 0 &&
    !isValidRemoteCommand(executableDraft);

  const disabledModelSet = useMemo(
    () => new Set(config.disabledModels),
    [config.disabledModels],
  );
  const totalModels = models !== null ? models.length : null;
  const enabledModelsCount = useMemo(
    () =>
      models !== null
        ? models.filter((model) => !disabledModelSet.has(model.id)).length
        : null,
    [models, disabledModelSet],
  );
  const hasDisabledModels =
    models !== null &&
    enabledModelsCount !== null &&
    enabledModelsCount < models.length;

  const persistEnvRows = (
    rows: Array<ProviderEnvEntry & { rowId: string }>,
  ) => {
    setEnvRows(rows);
    void updateConfig(provider.id, {
      env: rows
        .filter((row) => row.key.trim().length > 0)
        .map(({ key, value }) => ({ key: key.trim(), value })),
    }).catch(reportError);
  };

  const handleCopyLogin = async () => {
    const ok = await copyTextToClipboard(loginCommand);
    if (ok) {
      toast(
        isRemote
          ? t("settings.providers.copiedRemoteLogin", { cmd: loginCommand })
          : t("settings.providers.copiedLogin", { cmd: loginCommand }),
      );
    } else {
      toast(t("settings.providers.copyLoginFailed"), "error");
    }
  };

  const handleUpdate = async () => {
    try {
      const result = await useProvidersStore
        .getState()
        .updateProvider(provider.id);
      if (!result.newVersion) {
        toast(t("settings.providers.updatedNoVersion", { name }));
      } else if (result.newVersion === result.previousVersion) {
        toast(
          t("settings.providers.alreadyLatest", {
            name,
            version: result.newVersion,
          }),
        );
      } else {
        toast(
          t("settings.providers.updatedTo", {
            name,
            version: result.newVersion,
          }),
        );
      }
    } catch (error) {
      reportError(error);
    }
  };

  const handleToggleModel = (modelId: string, enabled: boolean) => {
    const latestDisabled = useProviderConfigsStore
      .getState()
      .getConfig(provider.id).disabledModels;
    const nextDisabled = enabled
      ? latestDisabled.filter((item) => item !== modelId)
      : latestDisabled.includes(modelId)
        ? latestDisabled
        : [...latestDisabled, modelId];
    void updateConfig(provider.id, { disabledModels: nextDisabled }).catch(
      reportError,
    );
  };

  const handleToggleModelsSection = () => {
    const next = !modelsExpanded;
    setModelsExpanded(next);
    if (next && effectiveEnabled && models === null && !modelsLoading) {
      const loader = onLoadModels ?? useProvidersStore.getState().loadModels;
      void loader(provider.id, false).catch(() => undefined);
    }
  };

  const handleRefreshModels = async () => {
    if (!effectiveEnabled || refreshingModels) return;
    setRefreshingModels(true);
    try {
      const loader = onLoadModels ?? useProvidersStore.getState().loadModels;
      const updated = await loader(provider.id, true);
      toast(
        t("settings.providers.modelsRefreshed", {
          name,
          count: updated.length,
        }),
      );
    } catch (error) {
      reportError(error);
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleEnabledChange = async (enabled: boolean) => {
    setSavingEnabled(true);
    try {
      await updateConfig(provider.id, { enabled });
      if (enabled && hostEnabled) {
        await onProbe(provider.id);
      } else if (!enabled) {
        useProvidersStore.setState(({ providers }) => ({
          providers: providers.map((item) =>
            item.id === provider.id
              ? {
                  ...item,
                  status: "notInstalled",
                  statusDetail: t("status.provider.disabled"),
                  capabilities: {
                    loadSession: false,
                    setModel: false,
                    setMode: false,
                    images: false,
                    slashCommands: false,
                    plan: false,
                    usage: false,
                  },
                }
              : item,
          ),
        }));
      }
    } catch (error) {
      await useProviderConfigsStore
        .getState()
        .loadConfig(provider.id)
        .catch(reportError);
      reportError(error);
    } finally {
      setSavingEnabled(false);
    }
  };

  const modelsSectionLabel = !effectiveEnabled
    ? t("settings.providers.modelsDisabledHeader", { label: disabledLabel })
    : totalModels !== null && enabledModelsCount !== null
      ? t("settings.providers.modelsCountHeader", {
          enabled: enabledModelsCount,
          total: totalModels,
        })
      : modelsLoading
        ? t("settings.providers.modelsLoadingHeader")
        : t("settings.providers.modelsHeader");

  const modelCountSummary =
    effectiveStatus === "disabled" || effectiveStatus === "notInstalled"
      ? "—"
      : totalModels === null
        ? modelsFailed && !modelsLoading
          ? t("settings.providers.fetchFailed")
          : t("common.loadingEllipsis")
        : enabledModelsCount !== null && enabledModelsCount < totalModels
          ? t("settings.providers.modelsCountPartial", {
              enabled: enabledModelsCount,
              total: totalModels,
            })
          : t("settings.providers.modelsCountTotal", { total: totalModels });

  return (
    <article
      className={
        nested ? "provider-card provider-card--nested" : "provider-card"
      }
      data-provider-id={provider.id}
      data-status={effectiveStatus}
      data-remote={isRemote || undefined}
      aria-label={t("settings.providers.cardAria", { name })}
    >
      <div className="provider-card-header">
        <div className="provider-card-identity">
          <ProviderDot
            provider={provider.id}
            muted={effectiveStatus !== "ready"}
          />
          <strong className="provider-card-name">{name}</strong>
          <Chip className="provider-id-chip" title={provider.id}>
            {remote && !remote.isCustomAcp ? `ssh:${remote.kind}` : provider.id}
          </Chip>
          {customAcp?.locationBadge}
          <ProviderStatusBadge
            status={effectiveStatus}
            disabledLabel={disabledLabel}
          />
        </div>
        <div className="provider-card-actions">
          <label
            className="provider-enable-control"
            htmlFor={`provider-enabled-${provider.id}`}
            title={
              !hostEnabled
                ? t("settings.providers.hostDisabledHint")
                : undefined
            }
          >
            <span>{t("common.enable")}</span>
            <Switch
              id={`provider-enabled-${provider.id}`}
              aria-label={t("settings.providers.enableAria", { name })}
              checked={config.enabled}
              disabled={
                !hostEnabled ||
                !configLoaded ||
                savingEnabled ||
                probing ||
                updating
              }
              onCheckedChange={(enabled) => void handleEnabledChange(enabled)}
            />
          </label>
          {(latest || updating) && (
            <Button
              variant="primary"
              disabled={updating || probing || savingEnabled}
              title={
                latest
                  ? t("settings.providers.updateTooltip", {
                      current:
                        provider.version ?? updateInfo?.currentVersion ?? "",
                      latest,
                    })
                  : undefined
              }
              onClick={() => void handleUpdate()}
            >
              {updating ? (
                <Loader2
                  className="settings-spin"
                  size={13}
                  aria-hidden="true"
                />
              ) : (
                <ArrowUpCircle size={13} aria-hidden="true" />
              )}
              {updating
                ? t("settings.providers.updating")
                : t("settings.providers.updateTo", { version: latest ?? "" })}
            </Button>
          )}
          <Button
            disabled={!effectiveEnabled || probing || savingEnabled || updating}
            onClick={() => void onProbe(provider.id)}
            aria-label={t("settings.providers.probeAria", { name })}
          >
            <RefreshCw
              size={13}
              aria-hidden="true"
              className={probing ? "settings-spin" : undefined}
            />
            {probing
              ? t("settings.providers.probing")
              : t("settings.providers.reprobe")}
          </Button>
          {!customAcp && (
            <Button
              disabled={!effectiveEnabled || updating}
              onClick={() => {
                void handleCopyLogin();
              }}
              aria-label={
                isRemote
                  ? t("settings.providers.copyRemoteLoginAria", { name })
                  : t("settings.providers.copyLoginAria", { name })
              }
            >
              <Copy size={13} aria-hidden="true" />
              {isRemote
                ? t("settings.providers.remoteLoginCmd")
                : t("settings.providers.copyLoginCmd")}
            </Button>
          )}
          {customAcp?.actions}
        </div>
      </div>

      <dl className="provider-meta-grid">
        <div className="provider-meta-item">
          <dt>{t("settings.providers.version")}</dt>
          <dd className="provider-version">
            <span>{provider.version ?? t("common.notDetected")}</span>
            {latest && (
              <span className="provider-version-latest">→ {latest}</span>
            )}
            {effectiveEnabled &&
              provider.status !== "notInstalled" &&
              !updating &&
              (checkingUpdate ? (
                <span className="provider-version-note" role="status">
                  {t("settings.providers.checkingUpdate")}
                </span>
              ) : updateInfo?.status === "error" ? (
                <span
                  className="provider-version-note"
                  title={updateInfo.error ?? undefined}
                >
                  {t("settings.providers.checkUpdateFailed")}
                </span>
              ) : updateInfo?.status === "upToDate" &&
                provider.version &&
                updateInfo.currentVersion === provider.version ? (
                <span className="provider-version-note">
                  {t("settings.providers.upToDate")}
                </span>
              ) : null)}
          </dd>
        </div>
        <div className="provider-meta-item">
          <dt>{t("settings.providers.modelCount")}</dt>
          <dd>{modelCountSummary}</dd>
        </div>
        <div className="provider-meta-item">
          <dt>{t("settings.providers.processMode")}</dt>
          <dd>
            {config.processMode === "perTask"
              ? t("settings.providers.processModePerTaskShort")
              : t("settings.providers.processModeSharedShort")}
          </dd>
        </div>
        <div className="provider-meta-item provider-meta-item--wide">
          <dt>
            {customAcp
              ? t("settings.providers.launchCmd")
              : isRemote
                ? t("settings.providers.remoteCmdPath")
                : t("settings.providers.executablePath")}
          </dt>
          <dd
            className="settings-mono-path"
            title={customAcp?.command ?? displayExecutable}
          >
            {customAcp?.command ?? displayExecutable}
            {!customAcp && config.executable && (
              <Chip className="provider-override-chip">
                {t("settings.providers.overridden")}
              </Chip>
            )}
          </dd>
        </div>
      </dl>

      {statusHint && (
        <div className="provider-status-hint" data-status={effectiveStatus}>
          <span>{statusHint}</span>
          {effectiveStatus === "notLoggedIn" && !customAcp && (
            <code className="provider-login-cmd">{loginCommand}</code>
          )}
        </div>
      )}

      {isMockApi && effectiveEnabled && !customAcp && (
        <div className="provider-mock-bar">
          <span className="provider-mock-label">
            {t("settings.providers.mockStatus")}
          </span>
          <div className="provider-mock-choices">
            {mockStatusChoices.map((choice) => {
              const active = provider.status === choice.status;
              return (
                <button
                  key={choice.status}
                  type="button"
                  className="provider-mock-btn"
                  data-active={active}
                  aria-pressed={active}
                  disabled={updating}
                  onClick={() =>
                    setMockProviderStatus(provider.id, choice.status)
                  }
                >
                  {t(choice.labelKey)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="provider-models-section">
        <div className="provider-models-header">
          <button
            type="button"
            className="provider-config-toggle"
            aria-expanded={modelsExpanded}
            disabled={updating}
            onClick={handleToggleModelsSection}
          >
            {modelsExpanded ? (
              <ChevronDown size={14} aria-hidden="true" />
            ) : (
              <ChevronRight size={14} aria-hidden="true" />
            )}
            <span>{modelsSectionLabel}</span>
          </button>
          {effectiveEnabled && (
            <div className="provider-models-actions">
              {hasDisabledModels && (totalModels ?? 0) > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="provider-models-reset-btn"
                  disabled={updating}
                  onClick={() =>
                    void updateConfig(provider.id, {
                      disabledModels: [],
                    }).catch(reportError)
                  }
                >
                  {t("settings.providers.enableAllModels")}
                </Button>
              ) : (totalModels ?? 0) > 0 ? (
                <span className="provider-config-note">
                  {t("settings.providers.hideDisabledNote")}
                </span>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                className="provider-models-refresh-btn"
                disabled={
                  refreshingModels ||
                  modelsLoading ||
                  probing ||
                  savingEnabled ||
                  updating
                }
                aria-label={t("settings.providers.refreshModelsAria", { name })}
                onClick={() => void handleRefreshModels()}
              >
                <RefreshCw
                  size={12}
                  aria-hidden="true"
                  className={refreshingModels ? "settings-spin" : undefined}
                />
                {refreshingModels
                  ? t("settings.providers.updating")
                  : t("settings.providers.refreshModels")}
              </Button>
            </div>
          )}
        </div>

        {modelsExpanded && (
          <div className="provider-models-panel">
            {!effectiveEnabled ? (
              <p className="provider-models-empty">
                {hostEnabled
                  ? t("settings.providers.modelsEnableAgentHint")
                  : t("settings.providers.modelsEnableHostHint")}
              </p>
            ) : modelsLoading && models === null ? (
              <p className="provider-models-empty">
                {t("settings.providers.modelsLoading")}
              </p>
            ) : !models || models.length === 0 ? (
              <p className="provider-models-empty">
                {t("settings.providers.modelsEmpty")}
              </p>
            ) : (
              <>
                {enabledModelsCount === 0 && (
                  <div className="provider-models-warning" role="status">
                    {t("settings.providers.allModelsDisabledWarn")}
                  </div>
                )}
                <ul
                  className="provider-models-list"
                  aria-label={t("settings.providers.modelsListAria", { name })}
                >
                  {models.map((model) => {
                    const enabled = !disabledModelSet.has(model.id);
                    return (
                      <li
                        key={model.id}
                        className="provider-model-row"
                        data-enabled={enabled}
                      >
                        <div className="provider-model-info">
                          <div className="provider-model-title">
                            <span className="provider-model-name">
                              {model.displayName}
                            </span>
                            {model.isDefault && (
                              <Chip className="provider-model-default-chip">
                                {t("common.default")}
                              </Chip>
                            )}
                          </div>
                          <code className="provider-model-id">{model.id}</code>
                        </div>
                        <Switch
                          aria-label={t("settings.providers.enableModelAria", {
                            name: model.displayName,
                          })}
                          checked={enabled}
                          disabled={!configLoaded || updating}
                          onCheckedChange={(checked) =>
                            handleToggleModel(model.id, checked)
                          }
                        />
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        )}
      </div>

      {!customAcp && (
        <div className="provider-config-footer">
          <button
            type="button"
            className="provider-config-toggle"
            aria-expanded={expanded}
            disabled={updating}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? (
              <ChevronDown size={14} aria-hidden="true" />
            ) : (
              <ChevronRight size={14} aria-hidden="true" />
            )}
            <span>{t("settings.providers.launchConfigToggle")}</span>
          </button>
          <span className="provider-config-note">
            {isMockApi
              ? t("settings.providers.configNoteMock")
              : t("settings.providers.configNoteDesktop")}
          </span>
        </div>
      )}

      {!customAcp && expanded && (
        <fieldset
          className="provider-config-form"
          disabled={updating}
          aria-label={t("settings.providers.launchConfigToggle")}
        >
          <div className="provider-field">
            <span className="settings-row-label">
              {t("settings.providers.processMode")}
            </span>
            <div
              className="settings-segmented settings-segmented--two"
              role="radiogroup"
              aria-label={t("settings.providers.processModeAria", { name })}
            >
              {processModeOptions.map((option) => {
                const active = config.processMode === option.value;
                return (
                  <label
                    key={option.value}
                    className="settings-segment"
                    data-active={active}
                  >
                    <input
                      type="radio"
                      className="sr-only"
                      name={`provider-process-mode-${provider.id}`}
                      value={option.value}
                      checked={active}
                      onChange={() =>
                        void updateConfig(provider.id, {
                          processMode: option.value,
                        }).catch(reportError)
                      }
                    />
                    <span className="settings-segment-title">
                      {t(option.labelKey)}
                    </span>
                    <span className="settings-segment-desc">
                      {t(option.descKey)}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="provider-field">
            <label
              className="settings-row-label"
              htmlFor={`provider-exec-${provider.id}`}
            >
              {isRemote
                ? t("settings.providers.customRemoteCmd")
                : t("settings.providers.customExecutable")}
            </label>
            <Input
              id={`provider-exec-${provider.id}`}
              placeholder={
                isRemote
                  ? t("settings.providers.customRemoteCmdPlaceholder", {
                      kind: remote?.kind ?? "agy",
                    })
                  : t("settings.providers.customExecutablePlaceholder")
              }
              value={executableDraft}
              onChange={(event) => {
                const next = event.target.value;
                setExecutableDraft(next);
                if (!isRemote || isValidRemoteCommand(next)) {
                  void updateConfig(provider.id, {
                    executable: next.trim() || null,
                  }).catch(reportError);
                }
              }}
            />
            {remoteCommandInvalid && (
              <p className="provider-field-error" role="status">
                {t("settings.providers.invalidRemoteCmd")}
              </p>
            )}
          </div>

          <div className="provider-field">
            <label
              className="settings-row-label"
              htmlFor={`provider-args-${provider.id}`}
            >
              {t("settings.providers.extraArgs")}
            </label>
            <Textarea
              id={`provider-args-${provider.id}`}
              rows={2}
              placeholder={"--verbose\n--profile=dev"}
              value={argsDraft}
              onChange={(event) => {
                const next = event.target.value;
                setArgsDraft(next);
                const parsed = next
                  .split(/\r?\n/)
                  .map((line) => line.trim())
                  .filter(Boolean);
                void updateConfig(provider.id, { extraArgs: parsed }).catch(
                  reportError,
                );
              }}
            />
          </div>

          <div className="provider-field">
            <div className="provider-env-header">
              <span className="settings-row-label">
                {t("settings.providers.envVars")}
              </span>
              <Button
                variant="ghost"
                onClick={() => {
                  const rowId = `${provider.id}-env-${nextRowSeq}`;
                  setNextRowSeq((seq) => seq + 1);
                  setEnvRows((rows) => [
                    ...rows,
                    { rowId, key: "", value: "" },
                  ]);
                }}
              >
                <Plus size={13} aria-hidden="true" />
                {t("settings.providers.addEnvVar")}
              </Button>
            </div>
            <p className="settings-row-desc">
              {t("settings.providers.envVarNoCreds")}
            </p>
            {envRows.length > 0 && (
              <div className="provider-env-list">
                {envRows.map((row) => (
                  <div key={row.rowId} className="provider-env-row">
                    <Input
                      aria-label={t("settings.providers.envKeyAria")}
                      placeholder="KEY"
                      value={row.key}
                      onChange={(event) =>
                        persistEnvRows(
                          envRows.map((item) =>
                            item.rowId === row.rowId
                              ? { ...item, key: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                    <Input
                      aria-label={t("settings.providers.envValueAria")}
                      placeholder="VALUE"
                      value={row.value}
                      onChange={(event) =>
                        persistEnvRows(
                          envRows.map((item) =>
                            item.rowId === row.rowId
                              ? { ...item, value: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                    <IconButton
                      label={t("settings.providers.deleteEnvVar")}
                      onClick={() =>
                        persistEnvRows(
                          envRows.filter((item) => item.rowId !== row.rowId),
                        )
                      }
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                ))}
              </div>
            )}
          </div>
        </fieldset>
      )}
    </article>
  );
}

/** Providers management section with live probe, status display, and per-provider config. */
export function ProvidersSection() {
  const t = useT();
  const allProviders = useProvidersStore((state) => state.providers);
  const providers = allProviders.filter(
    ({ id }) =>
      !id.startsWith("ssh:") &&
      !id.startsWith("acp:") &&
      !isCustomAcpProviderId(id),
  );
  const configs = useProviderConfigsStore((state) => state.configs);
  const loadedConfigs = useProviderConfigsStore((state) => state.loaded);
  const hosts = useSshHostsStore((state) => state.hosts);
  const loadProviders = useProvidersStore((state) => state.load);
  const probeProvider = useProvidersStore((state) => state.probe);
  const modelsByProvider = useProvidersStore((state) => state.modelsByProvider);
  const loadingModels = useProvidersStore((state) => state.loadingModels);
  const modelsFailed = useProvidersStore((state) => state.modelsFailed);
  const loadModels = useProvidersStore((state) => state.loadModels);
  const checkAllUpdates = useProvidersStore((state) => state.checkAllUpdates);

  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [probingAll, setProbingAll] = useState(false);

  useEffect(() => {
    if (providers.length === 0) {
      void loadProviders().catch(reportError);
    }
  }, [providers.length, loadProviders]);

  useEffect(() => {
    if (allProviders.length === 0) return;
    const { loaded, loadConfigs } = useProviderConfigsStore.getState();
    const missing = allProviders
      .map(({ id }) => id)
      .filter((id) => !loaded[id]);
    if (missing.length > 0) {
      void loadConfigs(missing);
    }
  }, [allProviders]);

  const enabledProviders = useMemo(
    () =>
      allProviders.filter(({ id }) => {
        const remote = parseRemoteProviderId(id);
        return (
          loadedConfigs[id] &&
          configs[id]?.enabled &&
          (!remote ||
            hosts.some((host) => host.id === remote.hostId && host.enabled))
        );
      }),
    [allProviders, configs, hosts, loadedConfigs],
  );

  useEffect(() => {
    void checkAllUpdates(
      enabledProviders
        .filter(
          ({ id, status }) =>
            !isCustomAcpProviderId(id) && status !== "notInstalled",
        )
        .map(({ id }) => id),
    );
  }, [checkAllUpdates, enabledProviders]);

  useEffect(() => {
    for (const provider of allProviders) {
      if (
        provider.id.startsWith("ssh:") ||
        (isCustomAcpProviderId(provider.id) && provider.status !== "ready") ||
        !configs[provider.id]?.enabled ||
        modelsByProvider[provider.id] !== undefined ||
        loadingModels[provider.id] ||
        modelsFailed[provider.id]
      ) {
        continue;
      }
      void loadModels(provider.id).catch(() => undefined);
    }
  }, [
    allProviders,
    configs,
    loadModels,
    loadingModels,
    modelsByProvider,
    modelsFailed,
  ]);

  const handleProbe = async (providerId: string) => {
    const remote = parseRemoteProviderId(providerId);
    if (
      !useProviderConfigsStore.getState().getConfig(providerId).enabled ||
      useProvidersStore.getState().updatingProviders[providerId] ||
      (remote &&
        !hosts.some((host) => host.id === remote.hostId && host.enabled))
    ) {
      return;
    }
    setProbingIds((prev) => ({ ...prev, [providerId]: true }));
    try {
      const result = await probeProvider(providerId);
      if (!isCustomAcpProviderId(providerId)) {
        void useProvidersStore.getState().checkUpdate(providerId, true);
      }
      await loadModels(providerId, true).catch(() => undefined);
      toast(
        t("settings.providers.probeDone", {
          name: result.displayName || result.id,
          status: providerStatusLabels[result.status],
        }),
      );
    } catch (error) {
      reportError(error);
    } finally {
      setProbingIds((prev) => ({ ...prev, [providerId]: false }));
    }
  };

  const handleProbeAll = async () => {
    setProbingAll(true);
    try {
      await Promise.all(enabledProviders.map(({ id }) => handleProbe(id)));
    } finally {
      setProbingAll(false);
    }
  };

  return (
    <section
      className="settings-section"
      aria-labelledby="settings-providers-h"
    >
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="settings-providers-h">{t("settings.providers.title")}</h2>
          <p>{t("settings.providers.subtitle")}</p>
        </div>
        {allProviders.length > 0 && (
          <Button
            disabled={probingAll || enabledProviders.length === 0}
            onClick={() => void handleProbeAll()}
          >
            <RefreshCw
              size={13}
              aria-hidden="true"
              className={probingAll ? "settings-spin" : undefined}
            />
            {t("settings.providers.probeAll")}
          </Button>
        )}
      </header>

      <h3 className="ssh-local-heading">
        {t("settings.providers.localHeading")}
      </h3>
      {providers.length === 0 ? (
        <EmptyState title={t("settings.providers.empty")}>
          <Button
            variant="primary"
            onClick={() => void loadProviders().catch(reportError)}
          >
            {t("settings.providers.refreshList")}
          </Button>
        </EmptyState>
      ) : (
        <div className="provider-card-list">
          {providers.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              models={modelsByProvider[provider.id] ?? null}
              modelsLoading={Boolean(loadingModels[provider.id])}
              modelsFailed={Boolean(modelsFailed[provider.id])}
              probing={Boolean(probingIds[provider.id])}
              onProbe={handleProbe}
              onLoadModels={loadModels}
            />
          ))}
        </div>
      )}
      <CustomAcpSection onProbe={handleProbe} probingIds={probingIds} />
      <SshHostsSection onProbe={handleProbe} probingIds={probingIds} />
    </section>
  );
}
