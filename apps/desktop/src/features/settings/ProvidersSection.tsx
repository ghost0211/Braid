import type { ProviderInfo, ProviderStatus } from "@braid/protocol-ts";
import {
  AlertCircle,
  AlertTriangle,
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
import { useCallback, useEffect, useState } from "react";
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
import { api, isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import {
  copyTextToClipboard,
  defaultProviderConfig,
  getProviderLoginCommand,
  getProviderStatusHint,
  type ProviderEnvEntry,
  type ProviderProcessMode,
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
}: {
  status: ProviderStatus | "disabled";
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
        {status === "disabled" ? "已停用" : providerStatusLabels[status]}
      </span>
    </span>
  );
}

interface ProviderCardProps {
  provider: ProviderInfo;
  modelCount: number | null;
  probing: boolean;
  onProbe: (providerId: string) => Promise<void>;
}

function ProviderCard({
  provider,
  modelCount,
  probing,
  onProbe,
}: ProviderCardProps) {
  const config = useProviderConfigsStore(
    (state) => state.configs[provider.id] ?? defaultProviderConfig,
  );
  const configLoaded = useProviderConfigsStore(
    (state) => state.loaded[provider.id] ?? false,
  );
  const updateConfig = useProviderConfigsStore((state) => state.updateConfig);

  const [savingEnabled, setSavingEnabled] = useState(false);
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

  const effectiveStatus = !config.enabled
    ? "disabled"
    : probing || savingEnabled
      ? "checking"
      : provider.status;
  const name = provider.displayName || provider.id;
  const loginCommand = getProviderLoginCommand(provider);
  const statusHint =
    config.enabled && effectiveStatus !== "checking"
      ? getProviderStatusHint(provider)
      : null;
  const displayExecutable =
    config.executable ?? provider.executable ?? "未检测到";

  const persistEnvRows = (
    rows: Array<ProviderEnvEntry & { rowId: string }>,
  ) => {
    setEnvRows(rows);
    updateConfig(provider.id, {
      env: rows
        .filter((row) => row.key.trim().length > 0)
        .map(({ key, value }) => ({ key: key.trim(), value })),
    });
  };

  const handleCopyLogin = async () => {
    const ok = await copyTextToClipboard(loginCommand);
    if (ok) {
      toast(`已复制登录命令：${loginCommand}`);
    } else {
      toast("复制失败，请手动复制命令", "error");
    }
  };

  const handleEnabledChange = async (enabled: boolean) => {
    setSavingEnabled(true);
    try {
      await updateConfig(provider.id, { enabled });
      if (enabled) {
        await onProbe(provider.id);
      } else {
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

  return (
    <article
      className="provider-card"
      data-provider-id={provider.id}
      data-status={effectiveStatus}
      aria-label={`${name} 配置卡片`}
    >
      <div className="provider-card-header">
        <div className="provider-card-identity">
          <ProviderDot
            provider={provider.id}
            muted={effectiveStatus !== "ready"}
          />
          <strong className="provider-card-name">
            {provider.displayName || provider.id}
          </strong>
          <Chip className="provider-id-chip">{provider.id}</Chip>
          <ProviderStatusBadge status={effectiveStatus} />
        </div>
        <div className="provider-card-actions">
          <label
            className="provider-enable-control"
            htmlFor={`provider-enabled-${provider.id}`}
          >
            <span>启用</span>
            <Switch
              id={`provider-enabled-${provider.id}`}
              aria-label={`启用 ${name}`}
              checked={config.enabled}
              disabled={!configLoaded || savingEnabled || probing}
              onCheckedChange={(enabled) => void handleEnabledChange(enabled)}
            />
          </label>
          <Button
            disabled={!config.enabled || probing || savingEnabled}
            onClick={() => void onProbe(provider.id)}
            aria-label={`重新检测 ${provider.displayName || provider.id}`}
          >
            <RefreshCw
              size={13}
              aria-hidden="true"
              className={probing ? "settings-spin" : undefined}
            />
            {probing ? "检测中…" : "重新检测"}
          </Button>
          <Button
            disabled={!config.enabled}
            onClick={() => {
              void handleCopyLogin();
            }}
            aria-label={`复制 ${provider.displayName || provider.id} 登录命令`}
          >
            <Copy size={13} aria-hidden="true" />
            复制登录命令
          </Button>
        </div>
      </div>

      <dl className="provider-meta-grid">
        <div className="provider-meta-item">
          <dt>版本</dt>
          <dd>{provider.version ?? "未检测到"}</dd>
        </div>
        <div className="provider-meta-item">
          <dt>模型数</dt>
          <dd>
            {effectiveStatus === "disabled" ||
            effectiveStatus === "notInstalled"
              ? "—"
              : modelCount === null
                ? "加载中…"
                : `${modelCount} 个模型`}
          </dd>
        </div>
        <div className="provider-meta-item">
          <dt>进程模式</dt>
          <dd>
            {config.processMode === "perTask" ? "每任务独立" : "共享进程池"}
          </dd>
        </div>
        <div className="provider-meta-item provider-meta-item--wide">
          <dt>可执行路径</dt>
          <dd className="settings-mono-path" title={displayExecutable}>
            {displayExecutable}
            {config.executable && (
              <Chip className="provider-override-chip">已覆盖</Chip>
            )}
          </dd>
        </div>
      </dl>

      {statusHint && (
        <div className="provider-status-hint" data-status={effectiveStatus}>
          <span>{statusHint}</span>
          {effectiveStatus === "notLoggedIn" && (
            <code className="provider-login-cmd">{loginCommand}</code>
          )}
        </div>
      )}

      {isMockApi && config.enabled && (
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

      <div className="provider-config-footer">
        <button
          type="button"
          className="provider-config-toggle"
          aria-expanded={expanded}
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

      {expanded && (
        <div className="provider-config-form">
          <div className="provider-field">
            <span className="settings-row-label">进程模式</span>
            <div
              className="settings-segmented settings-segmented--two"
              role="radiogroup"
              aria-label={`${provider.displayName || provider.id} 进程模式`}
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
                        updateConfig(provider.id, { processMode: option.value })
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
              自定义可执行路径
            </label>
            <Input
              id={`provider-exec-${provider.id}`}
              placeholder="留空则使用系统自动探测的路径"
              value={executableDraft}
              onChange={(event) => {
                const next = event.target.value;
                setExecutableDraft(next);
                updateConfig(provider.id, { executable: next.trim() || null });
              }}
            />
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
                updateConfig(provider.id, { extraArgs: parsed });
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
        </div>
      )}
    </article>
  );
}

/** Providers management section with live probe, status display, and per-provider config. */
export function ProvidersSection() {
  const allProviders = useProvidersStore((state) => state.providers);
  const providers = allProviders.filter(({ id }) => !id.startsWith("ssh:"));
  const configs = useProviderConfigsStore((state) => state.configs);
  const loadProviders = useProvidersStore((state) => state.load);
  const probeProvider = useProvidersStore((state) => state.probe);

  const [modelCounts, setModelCounts] = useState<Record<string, number | null>>(
    {},
  );
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [probingAll, setProbingAll] = useState(false);

  const fetchModelCount = useCallback(
    async (providerId: string, refresh = false) => {
      try {
        const models = await api.providerModels(providerId, refresh);
        setModelCounts((prev) => ({ ...prev, [providerId]: models.length }));
      } catch {
        setModelCounts((prev) => ({ ...prev, [providerId]: 0 }));
      }
    },
    [],
  );

  useEffect(() => {
    if (providers.length === 0) {
      void loadProviders().catch(reportError);
    }
  }, [providers.length, loadProviders]);

  useEffect(() => {
    if (providers.length === 0) return;
    const { loaded, loadConfigs } = useProviderConfigsStore.getState();
    void loadConfigs(
      allProviders
        .map(({ id }) => id)
        .filter((id) => !id.startsWith("ssh:") && !loaded[id]),
    );
  }, [allProviders, providers.length]);

  useEffect(() => {
    let cancelled = false;
    for (const provider of allProviders) {
      if (
        provider.id.startsWith("ssh:") ||
        !configs[provider.id]?.enabled ||
        modelCounts[provider.id] !== undefined
      )
        continue;
      void api
        .providerModels(provider.id)
        .then((models) => {
          if (!cancelled) {
            setModelCounts((prev) => ({
              ...prev,
              [provider.id]: models.length,
            }));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setModelCounts((prev) => ({ ...prev, [provider.id]: 0 }));
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [allProviders, configs, modelCounts]);

  const handleProbe = async (providerId: string) => {
    if (!useProviderConfigsStore.getState().getConfig(providerId).enabled)
      return;
    setProbingIds((prev) => ({ ...prev, [providerId]: true }));
    try {
      const result = await probeProvider(providerId);
      await fetchModelCount(providerId, true);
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
      await Promise.all(providers.map((provider) => handleProbe(provider.id)));
    } finally {
      setProbingAll(false);
    }
  };

  const hasEnabledProvider = providers.some(({ id }) => configs[id]?.enabled);

  return (
    <section
      className="settings-section"
      aria-labelledby="settings-providers-h"
    >
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="settings-providers-h">Providers</h2>
          <p>管理本地 Agent CLI 的检测状态、登录指引、进程模式与启动参数。</p>
        </div>
        {providers.length > 0 && (
          <Button
            disabled={probingAll || !hasEnabledProvider}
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
              modelCount={modelCounts[provider.id] ?? null}
              probing={Boolean(probingIds[provider.id])}
              onProbe={handleProbe}
            />
          ))}
        </div>
      )}
      <SshHostsSection />
    </section>
  );
}
