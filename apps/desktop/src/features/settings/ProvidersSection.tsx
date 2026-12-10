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
import { isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { CustomAcpSection } from "./CustomAcpSection";
import {
  copyTextToClipboard,
  defaultProviderConfig,
  getProviderLoginCommand,
  getProviderStatusHint,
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
  label: string;
}[] = [
  { status: "ready", label: "可用" },
  { status: "notLoggedIn", label: "未登录" },
  { status: "notInstalled", label: "未安装" },
  { status: "error", label: "异常" },
];

const processModeOptions: readonly {
  value: ProviderProcessMode;
  label: string;
  description: string;
}[] = [
  {
    value: "shared",
    label: "共享进程池（默认）",
    description: "同启动参数任务复用子进程，约节省 300MB 内存。",
  },
  {
    value: "perTask",
    label: "每任务独立进程",
    description: "每个任务启动独立子进程，彻底隔离运行状态。",
  },
];

function ProviderStatusBadge({
  status,
  disabledLabel = "已停用",
}: {
  status: ProviderStatus | "disabled";
  disabledLabel?: string;
}) {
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
        {status === "disabled" ? disabledLabel : providerStatusLabels[status]}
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
  customAcp?: { command: string; actions: ReactNode };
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
  const disabledLabel = !hostEnabled ? "主机已停用" : "已停用";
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
  const hostCommandFallback = remote
    ? remote.kind === "agy"
      ? sshHost?.agyCommand
      : sshHost?.codexCommand
    : null;
  const displayExecutable =
    config.executable ??
    hostCommandFallback ??
    provider.executable ??
    (remote ? remote.kind : "未检测到");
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
          ? `已复制远端登录命令：${loginCommand}`
          : `已复制登录命令：${loginCommand}`,
      );
    } else {
      toast("复制失败，请手动复制命令", "error");
    }
  };

  const handleUpdate = async () => {
    try {
      const result = await useProvidersStore
        .getState()
        .updateProvider(provider.id);
      if (!result.newVersion) {
        toast(`${name} 更新完成，暂未检测到版本号`);
      } else if (result.newVersion === result.previousVersion) {
        toast(`${name} 已是最新版本 ${result.newVersion}`);
      } else {
        toast(`${name} 已更新至 ${result.newVersion}`);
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
      toast(`已更新 ${name} 模型列表（共 ${updated.length} 个）`);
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
                  statusDetail: "已停用",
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
    ? `可用模型（${disabledLabel}）`
    : totalModels !== null && enabledModelsCount !== null
      ? `可用模型（已启用 ${enabledModelsCount} / 共 ${totalModels}）`
      : modelsLoading
        ? "可用模型（加载中…）"
        : "可用模型";

  const modelCountSummary =
    effectiveStatus === "disabled" || effectiveStatus === "notInstalled"
      ? "—"
      : totalModels === null
        ? modelsFailed && !modelsLoading
          ? "获取失败"
          : "加载中…"
        : enabledModelsCount !== null && enabledModelsCount < totalModels
          ? `${enabledModelsCount} / ${totalModels} 个模型`
          : `${totalModels} 个模型`;

  return (
    <article
      className={
        nested ? "provider-card provider-card--nested" : "provider-card"
      }
      data-provider-id={provider.id}
      data-status={effectiveStatus}
      data-remote={isRemote || undefined}
      aria-label={`${name} 配置卡片`}
    >
      <div className="provider-card-header">
        <div className="provider-card-identity">
          <ProviderDot
            provider={provider.id}
            muted={effectiveStatus !== "ready"}
          />
          <strong className="provider-card-name">{name}</strong>
          <Chip className="provider-id-chip" title={provider.id}>
            {remote ? `ssh:${remote.kind}` : provider.id}
          </Chip>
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
              !hostEnabled ? "主机已停用，请先启用所属 SSH 主机" : undefined
            }
          >
            <span>启用</span>
            <Switch
              id={`provider-enabled-${provider.id}`}
              aria-label={`启用 ${name}`}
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
                  ? `当前 ${provider.version ?? updateInfo?.currentVersion}，点击直接更新至 ${latest}`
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
              {updating ? "更新中…" : `更新至 ${latest}`}
            </Button>
          )}
          <Button
            disabled={!effectiveEnabled || probing || savingEnabled || updating}
            onClick={() => void onProbe(provider.id)}
            aria-label={`重新检测 ${name}`}
          >
            <RefreshCw
              size={13}
              aria-hidden="true"
              className={probing ? "settings-spin" : undefined}
            />
            {probing ? "检测中…" : "重新检测"}
          </Button>
          {!customAcp && (
            <Button
              disabled={!effectiveEnabled || updating}
              onClick={() => {
                void handleCopyLogin();
              }}
              aria-label={
                isRemote ? `复制 ${name} 远端登录命令` : `复制 ${name} 登录命令`
              }
            >
              <Copy size={13} aria-hidden="true" />
              {isRemote ? "远端登录命令" : "复制登录命令"}
            </Button>
          )}
          {customAcp?.actions}
        </div>
      </div>

      <dl className="provider-meta-grid">
        <div className="provider-meta-item">
          <dt>版本</dt>
          <dd className="provider-version">
            <span>{provider.version ?? "未检测到"}</span>
            {latest && (
              <span className="provider-version-latest">→ {latest}</span>
            )}
            {effectiveEnabled &&
              provider.status !== "notInstalled" &&
              !updating &&
              (checkingUpdate ? (
                <span className="provider-version-note" role="status">
                  检查更新中…
                </span>
              ) : updateInfo?.status === "error" ? (
                <span
                  className="provider-version-note"
                  title={updateInfo.error ?? undefined}
                >
                  检查更新失败
                </span>
              ) : updateInfo?.status === "upToDate" &&
                provider.version &&
                updateInfo.currentVersion === provider.version ? (
                <span className="provider-version-note">已是最新</span>
              ) : null)}
          </dd>
        </div>
        <div className="provider-meta-item">
          <dt>模型数</dt>
          <dd>{modelCountSummary}</dd>
        </div>
        <div className="provider-meta-item">
          <dt>进程模式</dt>
          <dd>
            {config.processMode === "perTask" ? "每任务独立" : "共享进程池"}
          </dd>
        </div>
        <div className="provider-meta-item provider-meta-item--wide">
          <dt>
            {customAcp ? "启动命令" : isRemote ? "远端命令路径" : "可执行路径"}
          </dt>
          <dd
            className="settings-mono-path"
            title={customAcp?.command ?? displayExecutable}
          >
            {customAcp?.command ?? displayExecutable}
            {!customAcp && config.executable && (
              <Chip className="provider-override-chip">已覆盖</Chip>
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
          <span className="provider-mock-label">Mock 状态模拟</span>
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
                  {choice.label}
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
                  全部启用
                </Button>
              ) : (totalModels ?? 0) > 0 ? (
                <span className="provider-config-note">
                  关闭后从新建任务和会话模型选择器中隐藏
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
                aria-label={`更新 ${name} 模型列表`}
                onClick={() => void handleRefreshModels()}
              >
                <RefreshCw
                  size={12}
                  aria-hidden="true"
                  className={refreshingModels ? "settings-spin" : undefined}
                />
                {refreshingModels ? "更新中…" : "更新模型列表"}
              </Button>
            </div>
          )}
        </div>

        {modelsExpanded && (
          <div className="provider-models-panel">
            {!effectiveEnabled ? (
              <p className="provider-models-empty">
                {hostEnabled
                  ? "启用该 Agent 后可加载并管理可用模型。"
                  : "开启所属 SSH 主机并启用该 Agent 后可管理可用模型。"}
              </p>
            ) : modelsLoading && models === null ? (
              <p className="provider-models-empty">正在加载模型列表…</p>
            ) : !models || models.length === 0 ? (
              <p className="provider-models-empty">
                暂无可用模型，请确认安装与登录状态后点击「更新模型列表」或「重新检测」。
              </p>
            ) : (
              <>
                {enabledModelsCount === 0 && (
                  <div className="provider-models-warning" role="status">
                    已停用全部模型，新建任务时将无法选择该 Agent 的模型。
                  </div>
                )}
                <ul
                  className="provider-models-list"
                  aria-label={`${name} 可用模型列表`}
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
                                默认
                              </Chip>
                            )}
                          </div>
                          <code className="provider-model-id">{model.id}</code>
                        </div>
                        <Switch
                          aria-label={`启用模型 ${model.displayName}`}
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
            <span>启动配置与进程模式</span>
          </button>
          <span className="provider-config-note">
            {isMockApi
              ? "写入 provider_configs.config_json（Mock 本地暂存）"
              : "持久化到 SQLite provider_configs.config_json，保存后作用于后续检测与会话"}
          </span>
        </div>
      )}

      {!customAcp && expanded && (
        <fieldset
          className="provider-config-form"
          disabled={updating}
          aria-label="启动配置与进程模式"
        >
          <div className="provider-field">
            <span className="settings-row-label">进程模式</span>
            <div
              className="settings-segmented settings-segmented--two"
              role="radiogroup"
              aria-label={`${name} 进程模式`}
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
                      {option.label}
                    </span>
                    <span className="settings-segment-desc">
                      {option.description}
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
              {isRemote ? "自定义远端命令路径" : "自定义可执行路径"}
            </label>
            <Input
              id={`provider-exec-${provider.id}`}
              placeholder={
                isRemote
                  ? `留空则沿用 SSH 主机配置或默认远端命令（${remote?.kind ?? "agy"}）`
                  : "留空则使用系统自动探测的路径"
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
                远端命令须为命令名或 POSIX 绝对路径（不能以 - 开头或包含 ..）。
              </p>
            )}
          </div>

          <div className="provider-field">
            <label
              className="settings-row-label"
              htmlFor={`provider-args-${provider.id}`}
            >
              额外启动参数（每行一个参数）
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
              <span className="settings-row-label">环境变量</span>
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
                添加变量
              </Button>
            </div>
            <p className="settings-row-desc">
              请勿在此填写账号或模型凭据，登录请始终通过各 CLI 自身命令完成。
            </p>
            {envRows.length > 0 && (
              <div className="provider-env-list">
                {envRows.map((row) => (
                  <div key={row.rowId} className="provider-env-row">
                    <Input
                      aria-label="环境变量名"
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
                      aria-label="环境变量值"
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
                      label="删除环境变量"
                      onClick={() =>
                        persistEnvRows(
                          envRows.filter((item) => item.rowId !== row.rowId),
                        )
                      }
                    >
                      <Trash2 size={14} />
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
  const allProviders = useProvidersStore((state) => state.providers);
  const providers = allProviders.filter(
    ({ id }) => !id.startsWith("ssh:") && !id.startsWith("acp:"),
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
            !id.startsWith("acp:") && status !== "notInstalled",
        )
        .map(({ id }) => id),
    );
  }, [checkAllUpdates, enabledProviders]);

  useEffect(() => {
    for (const provider of allProviders) {
      if (
        provider.id.startsWith("ssh:") ||
        (provider.id.startsWith("acp:") && provider.status !== "ready") ||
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
      if (!providerId.startsWith("acp:")) {
        void useProvidersStore.getState().checkUpdate(providerId, true);
      }
      await loadModels(providerId, true).catch(() => undefined);
      toast(
        `${result.displayName || result.id} 检测完成：${providerStatusLabels[result.status]}`,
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
          <h2 id="settings-providers-h">Providers</h2>
          <p>
            管理本地与 SSH 远程 Agent CLI
            的检测状态、可用模型、进程模式与启动参数。
          </p>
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
            全部重新检测
          </Button>
        )}
      </header>

      <h3 className="ssh-local-heading">本地 Providers</h3>
      {providers.length === 0 ? (
        <EmptyState title="尚未检测到任何 Provider">
          <Button
            variant="primary"
            onClick={() => void loadProviders().catch(reportError)}
          >
            刷新 Provider 列表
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
