import type {
  CustomAcpProviderConfig,
  ModelInfo,
  ProviderConfig,
  ProviderInfo,
  ProviderStatus,
  SshHostConfig,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  LogIn,
  LogOut,
  MinusCircle,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { useCustomAcpStore } from "../../stores/custom-acp";
import { useProviderAuthStore } from "../../stores/provider-auth";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { CustomAcpDialog, DeleteCustomAcpDialog } from "./CustomAcpSection";
import { getEndpointProviderKind } from "./endpoint-presets";
import { ProviderEndpointsPanel } from "./ProviderEndpointsPanel";
import {
  copyTextToClipboard,
  customAcpProviderId,
  defaultProviderConfig,
  getProviderInstallHint,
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
import {
  fallbackRemoteProvider,
  HostEditor,
  SSH_BUILTIN_KINDS,
  SshHostBar,
  sshHostAgentIds,
  toggleSshHostEnabled,
} from "./SshHostsSection";

const LOCAL_ENV_ID = "local";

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

/**
 * Returns true when a built-in provider should be shown in the primary agent rail.
 * Undetected built-ins (`notInstalled`, no known version, no custom executable override)
 * stay hidden by default behind the bottom collapsed micro-entry.
 */
export function isBuiltinProviderVisible(
  provider: ProviderInfo,
  config: ProviderConfig,
  preservedVersion?: string | null,
): boolean {
  if (provider.status !== "notInstalled") return true;
  const effectiveVersion =
    provider.version ?? (!config.enabled ? (preservedVersion ?? null) : null);
  if (effectiveVersion !== null && effectiveVersion.trim().length > 0) {
    return true;
  }
  if (config.executable !== null && config.executable.trim().length > 0) {
    return true;
  }
  return false;
}

function railDisplayName(provider: ProviderInfo): string {
  const remote = parseRemoteProviderId(provider.id);
  if (remote && !remote.isCustomAcp) {
    switch (remote.kind) {
      case "agy":
        return "Antigravity";
      case "codex":
        return "Codex";
      case "claude":
        return "Claude Code";
      case "opencode":
        return "OpenCode";
      case "pi":
        return "Pi";
    }
  }
  return provider.displayName || provider.id;
}

function formatCustomCommand(item: CustomAcpProviderConfig): string {
  return [item.command, ...item.args]
    .map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
    .join(" ");
}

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

function RailStatusGlyph({ status }: { status: ProviderStatus | "disabled" }) {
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
    <span className="providers-rail-status-icon" data-status={status}>
      <Icon
        size={12}
        aria-hidden="true"
        className={status === "checking" ? "settings-spin" : undefined}
      />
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
  /** High-density detail pane layout (4-col metadata bar, default-expanded 2-col models grid, inline primary launch settings). */
  detail?: boolean;
  /** Callback to remember a provider's detected version when the user disables it manually. */
  onPreserveVersion?: (providerId: string, version: string) => void;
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
  detail = false,
  onPreserveVersion,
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
  const authInfo = useProviderAuthStore(
    (state) => state.authInfoByProvider[provider.id],
  );
  const loadAuthInfo = useProviderAuthStore((state) => state.loadAuthInfo);
  const openLogin = useProviderAuthStore((state) => state.openLogin);
  const openLogout = useProviderAuthStore((state) => state.openLogout);

  const [savingEnabled, setSavingEnabled] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [modelsExpanded, setModelsExpanded] = useState(detail);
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
  const endpointKind = !customAcp ? getEndpointProviderKind(provider.id) : null;
  const effectiveEnabled = hostEnabled && config.enabled;

  useEffect(() => {
    if (!effectiveEnabled || customAcp || provider.status === "notInstalled") {
      return;
    }
    void loadAuthInfo(provider.id);
  }, [customAcp, effectiveEnabled, loadAuthInfo, provider.id, provider.status]);
  const disabledLabel = !hostEnabled
    ? t("status.provider.hostDisabled")
    : t("status.provider.disabled");
  const effectiveStatus = !effectiveEnabled
    ? "disabled"
    : probing || savingEnabled
      ? "checking"
      : provider.status;
  const name = provider.displayName || provider.id;

  useEffect(() => {
    if (
      modelsExpanded &&
      effectiveEnabled &&
      models === null &&
      !modelsLoading &&
      !modelsFailed
    ) {
      const loader = onLoadModels ?? useProvidersStore.getState().loadModels;
      void loader(provider.id, false).catch(() => undefined);
    }
  }, [
    effectiveEnabled,
    models,
    modelsExpanded,
    modelsFailed,
    modelsLoading,
    onLoadModels,
    provider.id,
  ]);

  const latest =
    effectiveEnabled &&
    provider.status !== "notInstalled" &&
    updateInfo?.status === "updateAvailable" &&
    updateInfo.currentVersion === provider.version &&
    updateInfo.canAutoUpdate
      ? updateInfo.latestVersion
      : null;
  const loginCommand = getProviderLoginCommand(provider, sshHost);
  const showUninstalledGuide =
    !effectiveEnabled &&
    hostEnabled &&
    !customAcp &&
    provider.status === "notInstalled" &&
    !provider.version &&
    !config.executable;
  const statusHint =
    effectiveEnabled && effectiveStatus !== "checking"
      ? getProviderStatusHint(provider)
      : showUninstalledGuide
        ? getProviderInstallHint(provider.id)
        : null;
  const hostCommandFallback =
    remote && !remote.isCustomAcp
      ? remote.kind === "agy"
        ? sshHost?.agyCommand
        : remote.kind === "claude"
          ? sshHost?.claudeCommand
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
  const advancedConfigCount =
    config.extraArgs.length +
    envRows.filter((row) => row.key.trim().length > 0).length;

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
    // Capture known detected version/executable before persisting so turning off
    // an installed agent preserves its version and does not vanish into hidden items.
    const storeProvider = useProvidersStore
      .getState()
      .providers.find((item) => item.id === provider.id);
    const previousVersion = provider.version ?? storeProvider?.version ?? null;
    const previousExecutable =
      provider.executable ?? storeProvider?.executable ?? null;
    if (!enabled && previousVersion) {
      onPreserveVersion?.(provider.id, previousVersion);
    }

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
                  version: item.version ?? previousVersion,
                  executable: item.executable ?? previousExecutable,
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

  const processModeField = (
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
              <span className="settings-segment-desc">{t(option.descKey)}</span>
            </label>
          );
        })}
      </div>
    </div>
  );

  const executableField = (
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
  );

  const advancedFields = (
    <>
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
              setEnvRows((rows) => [...rows, { rowId, key: "", value: "" }]);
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
    </>
  );

  const cardClassName = detail
    ? "provider-card provider-detail-pane"
    : nested
      ? "provider-card provider-card--nested"
      : "provider-card";

  return (
    <article
      className={cardClassName}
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
          {effectiveStatus === "ready" && authInfo?.authSource && (
            <Chip className="provider-auth-source-chip">
              {authInfo.authSource}
            </Chip>
          )}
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
            onClick={() => {
              void onProbe(provider.id).then(() => {
                if (!customAcp) void loadAuthInfo(provider.id);
              });
            }}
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
            <>
              {provider.status !== "notInstalled" &&
                authInfo?.supportsLogin !== false && (
                  <Button
                    variant={
                      effectiveStatus === "notLoggedIn" ? "primary" : "default"
                    }
                    disabled={
                      !effectiveEnabled || probing || savingEnabled || updating
                    }
                    onClick={() => openLogin(provider.id)}
                    aria-label={t("settings.providers.auth.loginAria", {
                      name,
                    })}
                  >
                    <LogIn size={13} aria-hidden="true" />
                    {effectiveStatus === "ready"
                      ? t("settings.providers.auth.reloginAction")
                      : t("settings.providers.auth.loginAction")}
                  </Button>
                )}
              {effectiveStatus === "ready" &&
                authInfo?.supportsLogout !== false && (
                  <Button
                    variant="ghost"
                    disabled={
                      !effectiveEnabled || probing || savingEnabled || updating
                    }
                    onClick={() => openLogout(provider.id)}
                    aria-label={t("settings.providers.auth.logoutAria", {
                      name,
                    })}
                  >
                    <LogOut size={13} aria-hidden="true" />
                    {t("settings.providers.auth.logoutAction")}
                  </Button>
                )}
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
            </>
          )}
          {customAcp?.actions}
        </div>
      </div>

      <dl
        className={
          detail
            ? "provider-meta-grid provider-meta-grid--detail"
            : "provider-meta-grid"
        }
      >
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
        <div
          className={
            detail
              ? "provider-meta-item provider-meta-item--path"
              : "provider-meta-item provider-meta-item--wide"
          }
        >
          <dt>
            {customAcp
              ? t("settings.providers.launchCmd")
              : isRemote
                ? t("settings.providers.remoteCmdPath")
                : t("settings.providers.executablePath")}
          </dt>
          <dd
            className="settings-mono-path provider-path-value"
            title={customAcp?.command ?? displayExecutable}
          >
            <span className="provider-path-text">
              {customAcp?.command ?? displayExecutable}
            </span>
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

      {endpointKind && (
        <ProviderEndpointsPanel
          providerId={provider.id}
          kind={endpointKind}
          isRemote={isRemote}
          config={config}
          disabled={!effectiveEnabled || updating}
        />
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

      {!customAcp && detail && (
        <div className="provider-detail-config" data-setting="launchArgsEnv">
          <fieldset
            className="provider-detail-primary-form"
            disabled={updating}
            aria-label={t("settings.providers.launchConfigToggle")}
          >
            {processModeField}
            {executableField}
          </fieldset>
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
              <span>{t("settings.providers.advancedLaunchToggle")}</span>
              {advancedConfigCount > 0 && (
                <Chip className="provider-advanced-count">
                  {t("settings.providers.advancedLaunchCount", {
                    count: advancedConfigCount,
                  })}
                </Chip>
              )}
            </button>
            <span className="provider-config-note">
              {isMockApi
                ? t("settings.providers.configNoteMock")
                : t("settings.providers.configNoteDesktop")}
            </span>
          </div>
          {expanded && (
            <fieldset
              className="provider-config-form"
              disabled={updating}
              aria-label={t("settings.providers.advancedLaunchToggle")}
            >
              {advancedFields}
            </fieldset>
          )}
        </div>
      )}

      {!customAcp && !detail && (
        <>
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

          {expanded && (
            <fieldset
              className="provider-config-form"
              disabled={updating}
              aria-label={t("settings.providers.launchConfigToggle")}
            >
              {processModeField}
              {executableField}
              {advancedFields}
            </fieldset>
          )}
        </>
      )}
    </article>
  );
}

type AcpDialogState =
  | { kind: "add"; defaultSshHostId: string }
  | { kind: "edit" | "delete"; config: CustomAcpProviderConfig };

interface EnvAgentModel {
  visibleBuiltins: ProviderInfo[];
  hiddenBuiltins: ProviderInfo[];
  customItems: CustomAcpProviderConfig[];
  visibleCount: number;
  statusTone: "ready" | "warning" | "disabled" | "neutral";
}

/** High-density 3-layer Providers workbench: environment tabs, agent rail, and detail pane. */
export function ProvidersSection() {
  const t = useT();
  const allProviders = useProvidersStore((state) => state.providers);
  const configs = useProviderConfigsStore((state) => state.configs);
  const loadedConfigs = useProviderConfigsStore((state) => state.loaded);
  const hosts = useSshHostsStore((state) => state.hosts);
  const loadSshHosts = useSshHostsStore((state) => state.load);
  const customAcpItems = useCustomAcpStore((state) => state.items);
  const loadCustomAcp = useCustomAcpStore((state) => state.load);
  const loadProviders = useProvidersStore((state) => state.load);
  const probeProvider = useProvidersStore((state) => state.probe);
  const modelsByProvider = useProvidersStore((state) => state.modelsByProvider);
  const loadingModels = useProvidersStore((state) => state.loadingModels);
  const modelsFailed = useProvidersStore((state) => state.modelsFailed);
  const loadModels = useProvidersStore((state) => state.loadModels);
  const checkAllUpdates = useProvidersStore((state) => state.checkAllUpdates);
  const updatesByProvider = useProvidersStore(
    (state) => state.updatesByProvider,
  );

  const [activeEnv, setActiveEnv] = useState<string>(LOCAL_ENV_ID);
  const [selectedByEnv, setSelectedByEnv] = useState<Record<string, string>>(
    {},
  );
  const [showHiddenByEnv, setShowHiddenByEnv] = useState<
    Record<string, boolean>
  >({});
  const [knownDisabledVersions, setKnownDisabledVersions] = useState<
    Record<string, string>
  >({});
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [probingAll, setProbingAll] = useState(false);
  const [enablingHost, setEnablingHost] = useState(false);
  const [editingHost, setEditingHost] = useState<
    SshHostConfig | null | undefined
  >(undefined);
  const [acpDialog, setAcpDialog] = useState<AcpDialogState | null>(null);

  const envTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const agentTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  // Keep a passive record of detected versions so disabling an installed agent
  // (or toggling an SSH host off and back on) keeps it visible as disabled.
  useEffect(() => {
    setKnownDisabledVersions((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const provider of allProviders) {
        if (
          provider.version &&
          provider.version.trim().length > 0 &&
          next[provider.id] !== provider.version
        ) {
          next[provider.id] = provider.version;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [allProviders]);

  const handlePreserveVersion = useCallback(
    (providerId: string, version: string) => {
      setKnownDisabledVersions((prev) =>
        prev[providerId] === version
          ? prev
          : { ...prev, [providerId]: version },
      );
    },
    [],
  );

  useEffect(() => {
    if (allProviders.length === 0) {
      void loadProviders().catch(reportError);
    }
  }, [allProviders.length, loadProviders]);

  useEffect(() => {
    void loadCustomAcp().catch(reportError);
    if (useSshHostsStore.getState().hosts.length === 0) {
      void loadSshHosts().catch(reportError);
    }
  }, [loadCustomAcp, loadSshHosts]);

  // Load configs for all known providers plus remote built-ins and custom ACP definitions.
  useEffect(() => {
    const ids = new Set<string>(allProviders.map(({ id }) => id));
    for (const host of hosts) {
      for (const id of sshHostAgentIds(host.id)) ids.add(id);
    }
    for (const item of customAcpItems) {
      ids.add(customAcpProviderId(item.id, item.sshHostId));
    }
    const { loaded, loadConfigs } = useProviderConfigsStore.getState();
    const missing = [...ids].filter((id) => !loaded[id]);
    if (missing.length > 0) {
      void loadConfigs(missing);
    }
  }, [allProviders, customAcpItems, hosts]);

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

  // Preload models for enabled local, enabled SSH built-in, and ready custom ACP providers.
  useEffect(() => {
    for (const provider of allProviders) {
      const remote = parseRemoteProviderId(provider.id);
      if (remote) {
        const host = hosts.find((candidate) => candidate.id === remote.hostId);
        if (!host?.enabled) continue;
        if (remote.isCustomAcp && provider.status !== "ready") continue;
      } else if (
        isCustomAcpProviderId(provider.id) &&
        provider.status !== "ready"
      ) {
        continue;
      }
      if (
        !loadedConfigs[provider.id] ||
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
    hosts,
    loadModels,
    loadedConfigs,
    loadingModels,
    modelsByProvider,
    modelsFailed,
  ]);

  const activeHost = useMemo(
    () =>
      activeEnv === LOCAL_ENV_ID
        ? undefined
        : hosts.find((host) => host.id === activeEnv),
    [activeEnv, hosts],
  );
  const resolvedEnv =
    activeEnv === LOCAL_ENV_ID || activeHost ? activeEnv : LOCAL_ENV_ID;

  useEffect(() => {
    if (activeEnv !== LOCAL_ENV_ID && !activeHost) {
      setActiveEnv(LOCAL_ENV_ID);
    }
  }, [activeEnv, activeHost]);

  const providerById = useMemo(
    () => new Map(allProviders.map((provider) => [provider.id, provider])),
    [allProviders],
  );

  const decorateWithKnownVersion = useCallback(
    (provider: ProviderInfo): ProviderInfo => {
      const cfg = configs[provider.id] ?? defaultProviderConfig;
      if (
        !cfg.enabled &&
        provider.version === null &&
        knownDisabledVersions[provider.id]
      ) {
        return { ...provider, version: knownDisabledVersions[provider.id] };
      }
      return provider;
    },
    [configs, knownDisabledVersions],
  );

  const envModels = useMemo(() => {
    const map = new Map<string, EnvAgentModel>();
    const hostIdSet = new Set(hosts.map((host) => host.id));

    const buildForEnv = (
      builtins: ProviderInfo[],
      customItems: CustomAcpProviderConfig[],
      hostEnabled: boolean,
    ): EnvAgentModel => {
      const visibleBuiltins: ProviderInfo[] = [];
      const hiddenBuiltins: ProviderInfo[] = [];
      for (const raw of builtins) {
        const provider = decorateWithKnownVersion(raw);
        const cfg = configs[provider.id] ?? defaultProviderConfig;
        const preserved = !cfg.enabled
          ? knownDisabledVersions[provider.id]
          : null;
        if (isBuiltinProviderVisible(provider, cfg, preserved)) {
          visibleBuiltins.push(provider);
        } else {
          hiddenBuiltins.push(provider);
        }
      }

      let statusTone: EnvAgentModel["statusTone"] = "neutral";
      if (!hostEnabled) {
        statusTone = "disabled";
      } else {
        const allVisibleStatuses = [
          ...visibleBuiltins.map((p) => {
            const cfg = configs[p.id] ?? defaultProviderConfig;
            return cfg.enabled ? p.status : "disabled";
          }),
          ...customItems.map((item) => {
            const id = customAcpProviderId(item.id, item.sshHostId);
            const p = providerById.get(id);
            const cfg = configs[id];
            if (cfg && !cfg.enabled) return "disabled";
            return p?.status ?? "checking";
          }),
        ];
        if (allVisibleStatuses.some((status) => status === "ready")) {
          statusTone = "ready";
        } else if (
          allVisibleStatuses.some(
            (status) => status === "notLoggedIn" || status === "error",
          )
        ) {
          statusTone = "warning";
        }
      }

      return {
        visibleBuiltins,
        hiddenBuiltins,
        customItems,
        visibleCount: visibleBuiltins.length + customItems.length,
        statusTone,
      };
    };

    const localBuiltins = allProviders.filter(
      ({ id }) =>
        !id.startsWith("ssh:") &&
        !id.startsWith("acp:") &&
        !isCustomAcpProviderId(id),
    );
    const localCustom = customAcpItems.filter(
      (item) => !item.sshHostId || !hostIdSet.has(item.sshHostId),
    );
    map.set(LOCAL_ENV_ID, buildForEnv(localBuiltins, localCustom, true));

    for (const host of hosts) {
      const hostBuiltins = host.enabled
        ? SSH_BUILTIN_KINDS.map((kind) => {
            const id = `ssh:${host.id}:${kind}`;
            return providerById.get(id) ?? fallbackRemoteProvider(host, kind);
          })
        : [];
      const hostCustom = customAcpItems.filter(
        (item) => item.sshHostId === host.id,
      );
      map.set(host.id, buildForEnv(hostBuiltins, hostCustom, host.enabled));
    }

    return map;
  }, [
    allProviders,
    configs,
    customAcpItems,
    decorateWithKnownVersion,
    hosts,
    knownDisabledVersions,
    providerById,
  ]);

  const currentEnvModel = envModels.get(resolvedEnv) ?? {
    visibleBuiltins: [],
    hiddenBuiltins: [],
    customItems: [],
    visibleCount: 0,
    statusTone: "neutral" as const,
  };
  const showHidden = Boolean(showHiddenByEnv[resolvedEnv]);

  const visibleAgentIds = useMemo(
    () => [
      ...currentEnvModel.visibleBuiltins.map((p) => p.id),
      ...currentEnvModel.customItems.map((item) =>
        customAcpProviderId(item.id, item.sshHostId),
      ),
    ],
    [currentEnvModel.customItems, currentEnvModel.visibleBuiltins],
  );
  const allEnvAgentIds = useMemo(
    () => [
      ...visibleAgentIds,
      ...currentEnvModel.hiddenBuiltins.map((p) => p.id),
    ],
    [currentEnvModel.hiddenBuiltins, visibleAgentIds],
  );
  const selectableRailIds = useMemo(
    () =>
      showHidden
        ? [
            ...visibleAgentIds,
            ...currentEnvModel.hiddenBuiltins.map((p) => p.id),
          ]
        : visibleAgentIds,
    [currentEnvModel.hiddenBuiltins, showHidden, visibleAgentIds],
  );

  const rememberedAgentId = selectedByEnv[resolvedEnv];
  const activeAgentId =
    rememberedAgentId && allEnvAgentIds.includes(rememberedAgentId)
      ? rememberedAgentId
      : (visibleAgentIds[0] ?? null);

  const selectAgent = useCallback(
    (agentId: string) => {
      setSelectedByEnv((prev) => ({ ...prev, [resolvedEnv]: agentId }));
    },
    [resolvedEnv],
  );

  const selectEnv = useCallback(
    (nextEnvId: string) => {
      setActiveEnv(nextEnvId);
      // When switching to another environment, avoid landing on a hidden item if
      // the hidden bucket is collapsed.
      const model = envModels.get(nextEnvId);
      if (model && !showHiddenByEnv[nextEnvId]) {
        const remembered = selectedByEnv[nextEnvId];
        const nextVisibleIds = [
          ...model.visibleBuiltins.map((p) => p.id),
          ...model.customItems.map((item) =>
            customAcpProviderId(item.id, item.sshHostId),
          ),
        ];
        if (remembered && !nextVisibleIds.includes(remembered)) {
          setSelectedByEnv((prev) => {
            const { [nextEnvId]: _removed, ...rest } = prev;
            return rest;
          });
        }
      }
    },
    [envModels, selectedByEnv, showHiddenByEnv],
  );

  const envTabOrder = useMemo(
    () => [LOCAL_ENV_ID, ...hosts.map((host) => host.id)],
    [hosts],
  );

  const handleEnvTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % envTabOrder.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + envTabOrder.length) % envTabOrder.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = envTabOrder.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const targetId = envTabOrder[nextIndex];
    selectEnv(targetId);
    envTabRefs.current[targetId]?.focus();
  };

  const handleAgentTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    agentId: string,
  ) => {
    const index = selectableRailIds.indexOf(agentId);
    if (index < 0 || selectableRailIds.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % selectableRailIds.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex =
        (index - 1 + selectableRailIds.length) % selectableRailIds.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = selectableRailIds.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const targetId = selectableRailIds[nextIndex];
    selectAgent(targetId);
    agentTabRefs.current[targetId]?.focus();
  };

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
      if (result.status === "notInstalled") {
        await useProviderConfigsStore
          .getState()
          .loadConfig(providerId)
          .catch(() => undefined);
      }
      if (
        !isCustomAcpProviderId(providerId) &&
        useProviderConfigsStore.getState().getConfig(providerId).enabled
      ) {
        void useProvidersStore.getState().checkUpdate(providerId, true);
      }
      if (useProviderConfigsStore.getState().getConfig(providerId).enabled) {
        await loadModels(providerId, true).catch(() => undefined);
      }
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

  const handleProbeCurrentEnv = async () => {
    setProbingAll(true);
    try {
      if (allProviders.length === 0) {
        await loadProviders();
      }
      const envIds = [
        ...currentEnvModel.visibleBuiltins.map((p) => p.id),
        ...currentEnvModel.hiddenBuiltins.map((p) => p.id),
        ...currentEnvModel.customItems.map((item) =>
          customAcpProviderId(item.id, item.sshHostId),
        ),
      ];
      const cfgState = useProviderConfigsStore.getState();
      await Promise.all(
        envIds
          .filter((id) => cfgState.getConfig(id).enabled)
          .map((id) => handleProbe(id)),
      );
    } catch (error) {
      reportError(error);
    } finally {
      setProbingAll(false);
    }
  };

  const handleEnableActiveHost = async () => {
    if (!activeHost || enablingHost) return;
    setEnablingHost(true);
    try {
      await toggleSshHostEnabled(activeHost, true);
    } catch (error) {
      reportError(error);
    } finally {
      setEnablingHost(false);
    }
  };

  const activeEnvLabel = activeHost
    ? activeHost.name
    : t("settings.providers.envLocal");

  const renderRailMeta = (
    providerId: string,
    provider: ProviderInfo | undefined,
    effectiveStatus: ProviderStatus | "disabled",
    orphanMissingHostId?: string,
  ): string => {
    if (orphanMissingHostId) {
      return t("settings.customAcp.hostMissingOption", {
        id: orphanMissingHostId,
      });
    }
    if (effectiveStatus === "disabled") return t("status.provider.disabled");
    if (effectiveStatus === "checking") return t("status.provider.checking");
    if (effectiveStatus === "notLoggedIn") {
      return provider?.version
        ? `${provider.version} · ${t("status.provider.notLoggedIn")}`
        : t("status.provider.notLoggedIn");
    }
    if (effectiveStatus === "error") return t("status.provider.error");
    if (effectiveStatus === "notInstalled") {
      return t("status.provider.notInstalled");
    }
    const parts: string[] = [];
    if (provider?.version) parts.push(provider.version);
    const models = modelsByProvider[providerId];
    if (models !== undefined && models.length > 0) {
      const cfg = configs[providerId] ?? defaultProviderConfig;
      const disabledSet = new Set(cfg.disabledModels);
      const enabledCount = models.filter((m) => !disabledSet.has(m.id)).length;
      parts.push(
        enabledCount < models.length
          ? t("settings.providers.modelsShort", {
              enabled: enabledCount,
              total: models.length,
            })
          : t("settings.providers.modelsTotalShort", { total: models.length }),
      );
    }
    return parts.join(" · ") || providerStatusLabels.ready;
  };

  const renderBuiltinTab = (provider: ProviderInfo, muted = false) => {
    const cfg = configs[provider.id] ?? defaultProviderConfig;
    const hostEnabled = activeHost ? activeHost.enabled : true;
    const effectiveEnabled = hostEnabled && cfg.enabled;
    const effectiveStatus: ProviderStatus | "disabled" = !effectiveEnabled
      ? "disabled"
      : probingIds[provider.id]
        ? "checking"
        : provider.status;
    const selected = activeAgentId === provider.id;
    const updateInfo = updatesByProvider[provider.id];
    const hasUpdate =
      effectiveEnabled &&
      provider.status !== "notInstalled" &&
      updateInfo?.status === "updateAvailable" &&
      updateInfo.currentVersion === provider.version &&
      updateInfo.canAutoUpdate &&
      Boolean(updateInfo.latestVersion);
    const shortName = railDisplayName(provider);
    const fullName = provider.displayName || provider.id;
    const statusLabel =
      effectiveStatus === "disabled"
        ? t("status.provider.disabled")
        : providerStatusLabels[effectiveStatus];
    const meta = renderRailMeta(provider.id, provider, effectiveStatus);

    return (
      <button
        key={provider.id}
        ref={(node) => {
          agentTabRefs.current[provider.id] = node;
        }}
        id={`provider-tab-${provider.id}`}
        type="button"
        role="tab"
        aria-selected={selected}
        aria-controls="providers-detail-panel"
        aria-label={`${fullName} (${statusLabel})`}
        tabIndex={selected ? 0 : -1}
        className={
          muted
            ? "providers-rail-item providers-rail-item--muted"
            : "providers-rail-item"
        }
        data-active={selected}
        data-status={effectiveStatus}
        data-provider-id={provider.id}
        onClick={() => selectAgent(provider.id)}
        onKeyDown={(event) => handleAgentTabKeyDown(event, provider.id)}
      >
        <div className="providers-rail-item-top">
          <ProviderDot
            provider={provider.id}
            muted={effectiveStatus !== "ready"}
          />
          <span className="providers-rail-name">{shortName}</span>
          <span className="providers-rail-badges">
            {hasUpdate && updateInfo?.latestVersion && (
              <span
                className="providers-rail-update-pill"
                title={t("settings.providers.updateAvailableShort", {
                  version: updateInfo.latestVersion,
                })}
              >
                <ArrowUp size={10} aria-hidden="true" />
              </span>
            )}
            <RailStatusGlyph status={effectiveStatus} />
          </span>
        </div>
        <span className="providers-rail-meta">{meta}</span>
      </button>
    );
  };

  const renderCustomAcpTab = (item: CustomAcpProviderConfig) => {
    const id = customAcpProviderId(item.id, item.sshHostId);
    const sshHost = item.sshHostId
      ? hosts.find((candidate) => candidate.id === item.sshHostId)
      : undefined;
    const orphanHostId =
      item.sshHostId && !sshHost ? item.sshHostId : undefined;
    const provider = providerById.get(id);
    const cfg = configs[id] ?? defaultProviderConfig;
    const hostEnabled = sshHost ? sshHost.enabled : !orphanHostId;
    const effectiveEnabled = hostEnabled && cfg.enabled;
    const effectiveStatus: ProviderStatus | "disabled" = orphanHostId
      ? "disabled"
      : !effectiveEnabled
        ? "disabled"
        : probingIds[id]
          ? "checking"
          : (provider?.status ?? "checking");
    const selected = activeAgentId === id;
    const statusLabel =
      effectiveStatus === "disabled"
        ? t("status.provider.disabled")
        : providerStatusLabels[effectiveStatus];
    const meta = renderRailMeta(id, provider, effectiveStatus, orphanHostId);

    return (
      <button
        key={id}
        ref={(node) => {
          agentTabRefs.current[id] = node;
        }}
        id={`provider-tab-${id}`}
        type="button"
        role="tab"
        aria-selected={selected}
        aria-controls="providers-detail-panel"
        aria-label={`${item.displayName} (${statusLabel})`}
        tabIndex={selected ? 0 : -1}
        className="providers-rail-item"
        data-active={selected}
        data-status={effectiveStatus}
        data-provider-id={id}
        onClick={() => selectAgent(id)}
        onKeyDown={(event) => handleAgentTabKeyDown(event, id)}
      >
        <div className="providers-rail-item-top">
          <ProviderDot provider={id} muted={effectiveStatus !== "ready"} />
          <span className="providers-rail-name">{item.displayName}</span>
          <span className="providers-rail-badges">
            <RailStatusGlyph status={effectiveStatus} />
          </span>
        </div>
        <span className="providers-rail-meta">{meta}</span>
      </button>
    );
  };

  // Resolve what should be rendered in the right detail pane.
  const activeBuiltin =
    currentEnvModel.visibleBuiltins.find((p) => p.id === activeAgentId) ??
    currentEnvModel.hiddenBuiltins.find((p) => p.id === activeAgentId);
  const activeCustomItem = currentEnvModel.customItems.find(
    (item) => customAcpProviderId(item.id, item.sshHostId) === activeAgentId,
  );

  const renderDetailPane = () => {
    if (activeCustomItem) {
      const id = customAcpProviderId(
        activeCustomItem.id,
        activeCustomItem.sshHostId,
      );
      const sshHost = activeCustomItem.sshHostId
        ? hosts.find((candidate) => candidate.id === activeCustomItem.sshHostId)
        : undefined;
      const provider = providerById.get(id);
      const cfg = configs[id];
      const definition = cfg
        ? {
            ...activeCustomItem,
            enabled: cfg.enabled,
            processMode: cfg.processMode,
          }
        : activeCustomItem;
      const locationBadge = activeCustomItem.sshHostId ? (
        <Chip
          className="custom-acp-host-badge"
          data-remote="true"
          title={
            sshHost
              ? `${sshHost.name} (${sshHost.host})`
              : activeCustomItem.sshHostId
          }
        >
          <Server size={11} aria-hidden="true" />
          {sshHost
            ? t("settings.customAcp.hostRemoteBadge", { name: sshHost.name })
            : t("settings.customAcp.hostMissingOption", {
                id: activeCustomItem.sshHostId,
              })}
        </Chip>
      ) : (
        <Chip className="custom-acp-host-badge" data-remote="false">
          <Monitor size={11} aria-hidden="true" />
          {t("settings.customAcp.hostLocalBadge")}
        </Chip>
      );
      const actions = (
        <>
          <Button
            onClick={() => setAcpDialog({ kind: "edit", config: definition })}
            aria-label={t("settings.customAcp.editAria", {
              name: activeCustomItem.displayName,
            })}
          >
            <Pencil size={13} aria-hidden="true" /> {t("common.edit")}
          </Button>
          <IconButton
            onClick={() => setAcpDialog({ kind: "delete", config: definition })}
            label={t("settings.customAcp.deleteAria", {
              name: activeCustomItem.displayName,
            })}
          >
            <Trash2 size={14} aria-hidden="true" />
          </IconButton>
        </>
      );

      if (!provider && activeCustomItem.sshHostId && !sshHost) {
        return (
          <article
            key={id}
            className="provider-card provider-detail-pane"
            data-provider-id={id}
            data-status="disabled"
            aria-label={t("settings.providers.cardAria", {
              name: activeCustomItem.displayName,
            })}
          >
            <div className="provider-card-header">
              <div className="provider-card-identity">
                <ProviderDot provider={id} muted />
                <strong className="provider-card-name">
                  {activeCustomItem.displayName}
                </strong>
                <Chip className="provider-id-chip" title={id}>
                  {id}
                </Chip>
                {locationBadge}
              </div>
              <div className="provider-card-actions">{actions}</div>
            </div>
            <div className="provider-status-hint" data-status="disabled">
              <span>
                {t("settings.customAcp.hostMissingHint", {
                  id: activeCustomItem.sshHostId,
                })}
              </span>
            </div>
          </article>
        );
      }

      if (!provider) {
        return (
          <article
            key={id}
            className="provider-card provider-detail-pane"
            data-provider-id={id}
            data-status="checking"
            aria-label={t("settings.providers.cardAria", {
              name: activeCustomItem.displayName,
            })}
          >
            <div className="provider-card-header">
              <div className="provider-card-identity">
                <ProviderDot provider={id} muted />
                <strong className="provider-card-name">
                  {activeCustomItem.displayName}
                </strong>
                <Chip className="provider-id-chip" title={id}>
                  {id}
                </Chip>
                {locationBadge}
              </div>
              <div className="provider-card-actions">{actions}</div>
            </div>
            <p className="custom-acp-empty">
              {t("settings.customAcp.fetchingStatus", {
                name: activeCustomItem.displayName,
              })}
            </p>
          </article>
        );
      }

      return (
        <ProviderCard
          key={id}
          provider={provider}
          models={modelsByProvider[id] ?? null}
          modelsLoading={Boolean(loadingModels[id])}
          modelsFailed={Boolean(modelsFailed[id])}
          probing={Boolean(probingIds[id])}
          onProbe={handleProbe}
          onLoadModels={loadModels}
          hostEnabled={sshHost ? sshHost.enabled : true}
          sshHost={sshHost}
          detail
          customAcp={{
            command: formatCustomCommand(activeCustomItem),
            locationBadge,
            actions,
          }}
        />
      );
    }

    if (activeBuiltin) {
      return (
        <ProviderCard
          key={activeBuiltin.id}
          provider={activeBuiltin}
          models={modelsByProvider[activeBuiltin.id] ?? null}
          modelsLoading={Boolean(loadingModels[activeBuiltin.id])}
          modelsFailed={Boolean(modelsFailed[activeBuiltin.id])}
          probing={Boolean(probingIds[activeBuiltin.id])}
          onProbe={handleProbe}
          onLoadModels={loadModels}
          hostEnabled={activeHost ? activeHost.enabled : true}
          sshHost={activeHost}
          onPreserveVersion={handlePreserveVersion}
          detail
        />
      );
    }

    if (activeHost && !activeHost.enabled) {
      return (
        <div className="providers-empty-panel" data-status="disabled">
          <EmptyState
            title={t("settings.providers.sshHostDisabledTitle", {
              name: activeHost.name,
            })}
          >
            <p className="providers-empty-desc">
              {t("settings.providers.sshHostDisabledDesc")}
            </p>
            <Button
              variant="primary"
              disabled={enablingHost}
              onClick={() => void handleEnableActiveHost()}
            >
              {t("settings.providers.enableHostNow")}
            </Button>
          </EmptyState>
        </div>
      );
    }

    return (
      <div className="providers-empty-panel">
        <EmptyState
          title={
            allProviders.length === 0
              ? t("settings.providers.empty")
              : t("settings.providers.emptyEnvTitle")
          }
        >
          <p className="providers-empty-desc">
            {t("settings.providers.emptyEnvDesc")}
          </p>
          <div className="providers-empty-actions">
            <Button
              variant="primary"
              disabled={probingAll}
              onClick={() => void handleProbeCurrentEnv()}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={probingAll ? "settings-spin" : undefined}
              />
              {t("settings.providers.reprobe")}
            </Button>
            <Button
              onClick={() =>
                setAcpDialog({
                  kind: "add",
                  defaultSshHostId: activeHost?.id ?? "",
                })
              }
            >
              <Plus size={13} aria-hidden="true" />
              {t("settings.customAcp.add")}
            </Button>
            {currentEnvModel.hiddenBuiltins.length > 0 && (
              <Button
                variant="ghost"
                onClick={() => {
                  setShowHiddenByEnv((prev) => ({
                    ...prev,
                    [resolvedEnv]: true,
                  }));
                  const firstHidden = currentEnvModel.hiddenBuiltins[0];
                  if (firstHidden) selectAgent(firstHidden.id);
                }}
              >
                {t("settings.providers.configureHidden")}
              </Button>
            )}
          </div>
        </EmptyState>
      </div>
    );
  };

  return (
    <section
      className="settings-section providers-section"
      aria-labelledby="settings-providers-h"
    >
      <header className="settings-section-header settings-section-header--row providers-page-header">
        <div>
          <h2 id="settings-providers-h">{t("settings.providers.title")}</h2>
          <p>{t("settings.providers.subtitle")}</p>
        </div>
        <div className="providers-header-actions" data-setting="customAcp">
          <Button
            onClick={() =>
              setAcpDialog({
                kind: "add",
                defaultSshHostId: activeHost?.id ?? "",
              })
            }
          >
            <Plus size={13} aria-hidden="true" />
            {t("settings.customAcp.add")}
          </Button>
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
        </div>
      </header>

      {/* Layer 1: Environment Tabs */}
      <div className="providers-env-bar">
        <div
          className="providers-env-tabs"
          data-setting="localProviders"
          role="tablist"
          aria-label={t("settings.providers.envTabsAria")}
        >
          {(() => {
            const localModel = envModels.get(LOCAL_ENV_ID);
            const selected = resolvedEnv === LOCAL_ENV_ID;
            return (
              <button
                ref={(node) => {
                  envTabRefs.current[LOCAL_ENV_ID] = node;
                }}
                id="providers-env-tab-local"
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="providers-env-panel"
                tabIndex={selected ? 0 : -1}
                className="providers-env-tab"
                data-active={selected}
                onClick={() => selectEnv(LOCAL_ENV_ID)}
                onKeyDown={(event) => handleEnvTabKeyDown(event, 0)}
              >
                <Monitor size={13} aria-hidden="true" />
                <span>{t("settings.providers.envLocal")}</span>
                <span className="providers-env-count">
                  {localModel?.visibleCount ?? 0}
                </span>
              </button>
            );
          })()}

          {hosts.map((host, idx) => {
            const model = envModels.get(host.id);
            const selected = resolvedEnv === host.id;
            return (
              <button
                key={host.id}
                ref={(node) => {
                  envTabRefs.current[host.id] = node;
                }}
                id={`providers-env-tab-${host.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="providers-env-panel"
                tabIndex={selected ? 0 : -1}
                className="providers-env-tab"
                data-active={selected}
                data-host-enabled={host.enabled}
                onClick={() => selectEnv(host.id)}
                onKeyDown={(event) => handleEnvTabKeyDown(event, idx + 1)}
              >
                <Server size={13} aria-hidden="true" />
                <span className="providers-env-tab-name">{host.name}</span>
                <span
                  className="providers-env-dot"
                  data-tone={model?.statusTone ?? "neutral"}
                  aria-hidden="true"
                />
                {!host.enabled && (
                  <span className="providers-env-disabled-tag">
                    {t("status.provider.disabled")}
                  </span>
                )}
                <span className="providers-env-count">
                  {model?.visibleCount ?? 0}
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="providers-env-add"
          data-setting="sshHosts"
          aria-label={t("settings.ssh.add")}
          onClick={() => setEditingHost(null)}
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t("settings.providers.addHostShort")}</span>
        </button>
      </div>

      {/* Environment Content Panel */}
      <div
        id="providers-env-panel"
        className="providers-env-panel"
        role="tabpanel"
        aria-labelledby={
          resolvedEnv === LOCAL_ENV_ID
            ? "providers-env-tab-local"
            : `providers-env-tab-${resolvedEnv}`
        }
      >
        {activeHost && (
          <SshHostBar
            host={activeHost}
            edit={() => setEditingHost(activeHost)}
            onProbe={handleProbe}
            onDeleted={() => setActiveEnv(LOCAL_ENV_ID)}
          />
        )}

        {activeHost &&
        !activeHost.enabled &&
        currentEnvModel.customItems.length === 0 ? (
          renderDetailPane()
        ) : (
          <div className="providers-workbench">
            {/* Layer 2: Left Agent Rail */}
            <div className="providers-rail">
              {activeHost && !activeHost.enabled && (
                <div className="providers-rail-disabled-banner">
                  <span>
                    {t("settings.providers.sshHostDisabledTitle", {
                      name: activeHost.name,
                    })}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    className="providers-rail-enable-btn"
                    disabled={enablingHost}
                    onClick={() => void handleEnableActiveHost()}
                  >
                    {t("settings.providers.enableHostNow")}
                  </Button>
                </div>
              )}

              <div
                className="providers-rail-list"
                role="tablist"
                aria-orientation="vertical"
                aria-label={t("settings.providers.agentTabsAria")}
              >
                {currentEnvModel.visibleBuiltins.map((provider) =>
                  renderBuiltinTab(provider),
                )}

                <div className="providers-rail-group-head">
                  <h3 className="providers-rail-group-title">
                    {t("settings.customAcp.heading")}
                  </h3>
                  <IconButton
                    className="providers-rail-add-btn"
                    label={t("settings.providers.addCustomAcpInEnvAria", {
                      env: activeEnvLabel,
                    })}
                    onClick={() =>
                      setAcpDialog({
                        kind: "add",
                        defaultSshHostId: activeHost?.id ?? "",
                      })
                    }
                  >
                    <Plus size={12} aria-hidden="true" />
                  </IconButton>
                </div>

                {currentEnvModel.customItems.map((item) =>
                  renderCustomAcpTab(item),
                )}

                {showHidden && currentEnvModel.hiddenBuiltins.length > 0 && (
                  <div className="providers-rail-hidden-list">
                    <p className="providers-rail-hidden-hint">
                      {t("settings.providers.hiddenBuiltinsHint")}
                    </p>
                    {currentEnvModel.hiddenBuiltins.map((provider) =>
                      renderBuiltinTab(provider, true),
                    )}
                  </div>
                )}
              </div>

              {currentEnvModel.hiddenBuiltins.length > 0 && (
                <div className="providers-rail-hidden-footer">
                  <button
                    type="button"
                    className="providers-rail-hidden-toggle"
                    aria-expanded={showHidden}
                    onClick={() =>
                      setShowHiddenByEnv((prev) => ({
                        ...prev,
                        [resolvedEnv]: !prev[resolvedEnv],
                      }))
                    }
                  >
                    {showHidden ? (
                      <ChevronDown size={12} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={12} aria-hidden="true" />
                    )}
                    <span>
                      {t("settings.providers.hiddenBuiltinsToggle", {
                        count: currentEnvModel.hiddenBuiltins.length,
                      })}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {/* Layer 3: Right Detail Pane */}
            <div
              id="providers-detail-panel"
              className="providers-detail-host"
              role="tabpanel"
              aria-labelledby={
                activeAgentId ? `provider-tab-${activeAgentId}` : undefined
              }
            >
              {renderDetailPane()}
            </div>
          </div>
        )}
      </div>

      {editingHost !== undefined && (
        <HostEditor
          initial={editingHost}
          close={() => setEditingHost(undefined)}
          onSaved={(saved) => {
            if (!editingHost) {
              setActiveEnv(saved.id);
            }
          }}
        />
      )}

      {acpDialog?.kind === "add" && (
        <CustomAcpDialog
          defaultSshHostId={acpDialog.defaultSshHostId}
          onClose={() => setAcpDialog(null)}
          onSaved={(saved) => {
            const targetEnv =
              saved.sshHostId && hosts.some((h) => h.id === saved.sshHostId)
                ? saved.sshHostId
                : LOCAL_ENV_ID;
            const registeredId = customAcpProviderId(saved.id, saved.sshHostId);
            setActiveEnv(targetEnv);
            setSelectedByEnv((prev) => ({
              ...prev,
              [targetEnv]: registeredId,
            }));
          }}
        />
      )}

      {acpDialog?.kind === "edit" && (
        <CustomAcpDialog
          config={acpDialog.config}
          onClose={() => setAcpDialog(null)}
          onSaved={(saved) => {
            const targetEnv =
              saved.sshHostId && hosts.some((h) => h.id === saved.sshHostId)
                ? saved.sshHostId
                : LOCAL_ENV_ID;
            const registeredId = customAcpProviderId(saved.id, saved.sshHostId);
            setActiveEnv(targetEnv);
            setSelectedByEnv((prev) => ({
              ...prev,
              [targetEnv]: registeredId,
            }));
          }}
        />
      )}

      {acpDialog?.kind === "delete" && (
        <DeleteCustomAcpDialog
          config={acpDialog.config}
          onClose={() => setAcpDialog(null)}
        />
      )}
    </section>
  );
}
