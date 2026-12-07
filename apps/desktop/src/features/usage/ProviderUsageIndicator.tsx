import type { ProviderInfo, ProviderUsage } from "@braid/protocol-ts";
import { Gauge, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Popover, ProviderDot, Tooltip } from "../../components/ui";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useProviderConfigsStore } from "../settings/provider-meta";
import {
  canQueryUsage,
  isQuotaProviderEnabled,
  useManualProviderUsageRefresh,
} from "./useProviderUsageRefresh";
import "./usage.css";

const LOCAL_TAB_KEY = "local";

const providerStatuses = {
  ready: "就绪",
  notInstalled: "未安装",
  notLoggedIn: "未登录",
  error: "异常",
  checking: "检测中",
};

const percentFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 1,
});

const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** Converts protocol `usedPercent` into remaining available percentage rounded to 0.1%. */
export function computeAvailablePercent(usedPercent: number): number {
  return Math.round(Math.min(100, Math.max(0, 100 - usedPercent)) * 10) / 10;
}

/** Maps remaining available quota percentage to alert severity (`<=5%` error, `<=20%` approval). */
export function availableQuotaLevel(availablePercent: number) {
  if (availablePercent <= 5) return "error";
  if (availablePercent <= 20) return "approval";
  return undefined;
}

function parseRemoteHostId(providerId: string): string | null {
  if (!providerId.startsWith("ssh:")) return null;
  const rest = providerId.slice(4);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  return rest.slice(0, sep);
}

function extractHostSuffix(displayName: string): string | null {
  const parts = displayName.split("·");
  if (parts.length < 2) return null;
  const suffix = parts.slice(1).join("·").trim();
  return suffix.length > 0 ? suffix : null;
}

function stripHostSuffix(provider: ProviderInfo): string {
  const raw = provider.displayName.trim();
  if (raw.includes("·")) {
    const head = raw.split("·")[0]?.trim();
    if (head) return head;
  }
  if (provider.id.endsWith(":agy")) return "Antigravity";
  if (provider.id.endsWith(":codex")) return "Codex";
  return raw || provider.id;
}

function resetCountdown(resetsAt: number, now: number) {
  const remainingMinutes = Math.ceil((resetsAt - now) / 60_000);
  if (remainingMinutes <= 0) return "已到重置时间";
  const days = Math.floor(remainingMinutes / 1440);
  const hours = Math.floor(remainingMinutes / 60) % 24;
  const minutes = remainingMinutes % 60;
  const parts = [
    days && `${days} 天`,
    hours && `${hours} 小时`,
    !days && minutes && `${minutes} 分钟`,
  ].filter(Boolean);
  return `${parts.join(" ")}后重置`;
}

function minAvailableQuota(
  usage: ProviderUsage | null | undefined,
): number | null {
  const values = (usage?.items ?? [])
    .map((item) => item.usedPercent)
    .filter((value): value is number => value !== null)
    .map(computeAvailablePercent);
  if (values.length === 0) return null;
  return Math.min(...values);
}

interface HostQuotaTab {
  key: string;
  label: string;
  isRemote: boolean;
  providers: ProviderInfo[];
}

function sortTabProviders(
  list: readonly ProviderInfo[],
  usageByProvider: Record<string, ProviderUsage | null>,
): ProviderInfo[] {
  return [...list].sort((a, b) => {
    const aHas =
      (usageByProvider[a.id]?.items.length ?? 0) > 0
        ? 2
        : a.status === "ready"
          ? 1
          : 0;
    const bHas =
      (usageByProvider[b.id]?.items.length ?? 0) > 0
        ? 2
        : b.status === "ready"
          ? 1
          : 0;
    return bHas - aHas;
  });
}

function QuotaCard({
  provider,
  displayName,
  usage,
  now,
}: {
  provider: ProviderInfo;
  displayName?: string;
  usage: ProviderUsage | null | undefined;
  now: number;
}) {
  const items = usage?.items ?? [];
  const isReady = provider.status === "ready";
  const hasSnapshot = usage !== undefined;
  const title = displayName ?? (provider.displayName || provider.id);

  return (
    <div className="provider-usage-card">
      <div className="provider-usage-head">
        <ProviderDot provider={provider.id} muted={!isReady} />
        <strong title={title}>{title}</strong>
        <span className="provider-usage-status">
          {providerStatuses[provider.status]}
          {provider.version && ` · ${provider.version}`}
        </span>
      </div>
      {!isReady && provider.statusDetail && (
        <div className="provider-usage-detail">{provider.statusDetail}</div>
      )}
      {items.length > 0 && (
        <div className="provider-quota-items">
          {items.map((item) => {
            const usedPercent = item.usedPercent;
            const available =
              usedPercent !== null
                ? computeAvailablePercent(usedPercent)
                : null;
            const level =
              available !== null ? availableQuotaLevel(available) : undefined;
            return (
              <div className="provider-quota" key={item.label}>
                <div className="provider-quota-heading">
                  <span className="provider-quota-label" title={item.label}>
                    {item.label}
                  </span>
                  {available !== null ? (
                    <span
                      className="provider-quota-pct"
                      data-quota-level={level}
                    >
                      可用 {percentFormat.format(available)}%
                    </span>
                  ) : item.detail ? (
                    <span className="provider-quota-value">{item.detail}</span>
                  ) : null}
                </div>
                {available !== null && (
                  <progress
                    aria-label={`${item.label}可用额度`}
                    max={100}
                    value={available}
                    data-quota-level={level}
                  />
                )}
                {item.resetsAt !== null && (
                  <div className="provider-quota-reset">
                    {resetCountdown(item.resetsAt, now)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {isReady &&
        items.length === 0 &&
        (!provider.capabilities.usage || hasSnapshot) && (
          <div className="provider-usage-detail">当前配置未上报官方额度</div>
        )}
      {isReady &&
        items.length === 0 &&
        provider.capabilities.usage &&
        !hasSnapshot && (
          <div className="provider-usage-detail">点击刷新以查询最新额度</div>
        )}
    </div>
  );
}

const OPEN_AUTO_REFRESH_DEBOUNCE_MS = 4_000;

/**
 * Click-to-open account quota mounted at the bottom of the left 48px icon rail.
 * Splits enabled providers into a local tab and per-SSH-host tabs, refreshes only
 * the active tab on demand with a short per-tab debounce, never polls in background,
 * and presents remaining available quota percentages.
 */
export function AccountQuotaRing() {
  const providers = useProvidersStore((state) => state.providers);
  const sshHosts = useSshHostsStore((state) => state.hosts);
  const configs = useProviderConfigsStore((state) => state.configs);
  const usageByProvider = useProvidersStore((state) => state.usage);
  const {
    isScopeRefreshing,
    lastRefreshedAt,
    lastRefreshedAtByScope,
    refreshFor,
  } = useManualProviderUsageRefresh();
  const [open, setOpen] = useState(false);
  const [activeTabKey, setActiveTabKey] = useState(LOCAL_TAB_KEY);
  const [now, setNow] = useState(Date.now);
  const lastRefreshStartedByTabRef = useRef<Record<string, number>>({});

  const enabledProviders = useMemo(
    () =>
      providers.filter((provider) =>
        isQuotaProviderEnabled(provider, configs[provider.id]),
      ),
    [providers, configs],
  );

  const tabs = useMemo<HostQuotaTab[]>(() => {
    const localProviders: ProviderInfo[] = [];
    const remoteByHost = new Map<string, ProviderInfo[]>();
    const encounterOrder: string[] = [];

    for (const provider of enabledProviders) {
      const hostId = parseRemoteHostId(provider.id);
      if (hostId === null) {
        localProviders.push(provider);
      } else {
        const list = remoteByHost.get(hostId);
        if (list) {
          list.push(provider);
        } else {
          remoteByHost.set(hostId, [provider]);
          encounterOrder.push(hostId);
        }
      }
    }

    const hostNameById = new Map(
      sshHosts
        .filter((host) => host.name.trim().length > 0)
        .map((host) => [host.id, host.name.trim()]),
    );
    const orderedHostIds: string[] = [];
    for (const host of sshHosts) {
      if (remoteByHost.has(host.id)) orderedHostIds.push(host.id);
    }
    for (const hostId of encounterOrder) {
      if (!orderedHostIds.includes(hostId)) orderedHostIds.push(hostId);
    }

    const remoteTabs: HostQuotaTab[] = orderedHostIds.map((hostId) => {
      const hostProviders = remoteByHost.get(hostId) ?? [];
      const fallbackName = hostProviders
        .map((provider) => extractHostSuffix(provider.displayName))
        .find((value): value is string => value !== null);
      return {
        key: `ssh:${hostId}`,
        label: hostNameById.get(hostId) ?? fallbackName ?? hostId,
        isRemote: true,
        providers: sortTabProviders(hostProviders, usageByProvider),
      };
    });

    return [
      {
        key: LOCAL_TAB_KEY,
        label: "本机",
        isRemote: false,
        providers: sortTabProviders(localProviders, usageByProvider),
      },
      ...remoteTabs,
    ];
  }, [enabledProviders, sshHosts, usageByProvider]);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.key === activeTabKey) ?? tabs[0],
    [tabs, activeTabKey],
  );
  const hasRemoteTabs = tabs.length > 1;

  const activeRefreshing = isScopeRefreshing(activeTab.key);
  const activeScopeLastRefreshedAt =
    lastRefreshedAtByScope[activeTab.key] ?? lastRefreshedAt;

  const activeFetchedEntries = activeTab.providers
    .map(({ id }) => usageByProvider[id])
    .filter((entry) => entry !== undefined);
  const hasTabFetched =
    activeFetchedEntries.length > 0 || activeScopeLastRefreshedAt !== null;
  const hasAnyItems = activeFetchedEntries.some(
    (entry) => (entry?.items.length ?? 0) > 0,
  );
  const latestFetchedAt = activeFetchedEntries.reduce<number | null>(
    (latest, cur) => {
      if (!cur) return latest;
      return latest === null || cur.fetchedAt > latest ? cur.fetchedAt : latest;
    },
    activeScopeLastRefreshedAt,
  );

  useEffect(() => {
    if (!open || !hasAnyItems) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [open, hasAnyItems]);

  const hasReadyQueryable = activeTab.providers.some(canQueryUsage);

  function maybeAutoRefreshTab(tab: HostQuotaTab) {
    const queryableIds = tab.providers
      .filter(canQueryUsage)
      .map((provider) => provider.id);
    if (queryableIds.length === 0 || isScopeRefreshing(tab.key)) return;
    const nowMs = Date.now();
    const lastAt = Math.max(
      lastRefreshStartedByTabRef.current[tab.key] ?? Number.NEGATIVE_INFINITY,
      lastRefreshedAtByScope[tab.key] ?? Number.NEGATIVE_INFINITY,
      lastRefreshedAt ?? Number.NEGATIVE_INFINITY,
    );
    if (nowMs - lastAt < OPEN_AUTO_REFRESH_DEBOUNCE_MS) return;
    lastRefreshStartedByTabRef.current[tab.key] = nowMs;
    void refreshFor(queryableIds, tab.key);
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) return;
    const localTab = tabs[0];
    setActiveTabKey(localTab.key);
    maybeAutoRefreshTab(localTab);
  }

  function handleSelectTab(tab: HostQuotaTab) {
    setActiveTabKey(tab.key);
    maybeAutoRefreshTab(tab);
  }

  function handleManualRefresh() {
    const queryableIds = activeTab.providers
      .filter(canQueryUsage)
      .map((provider) => provider.id);
    if (activeRefreshing || queryableIds.length === 0) return;
    lastRefreshStartedByTabRef.current[activeTab.key] = Date.now();
    void refreshFor(queryableIds, activeTab.key);
  }

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Tooltip content="账号额度" side="right">
        <Popover.Trigger asChild>
          <button
            type="button"
            className="app-rail-btn"
            aria-label="账号额度"
            data-active={open || undefined}
          >
            <Gauge size={17} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </Popover.Trigger>
      </Tooltip>
      <Popover.Content
        side="right"
        align="end"
        sideOffset={8}
        className="account-quota-popover"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div className="account-quota-header">
          <div className="account-quota-heading">
            <span className="account-quota-title">账号额度</span>
            <span className="account-quota-updated">
              {latestFetchedAt !== null
                ? `${timeFormat.format(latestFetchedAt)} 更新`
                : activeRefreshing
                  ? "刷新中…"
                  : "点开自动刷新"}
            </span>
          </div>
          <button
            type="button"
            className="account-quota-refresh"
            aria-label="刷新账号额度"
            disabled={activeRefreshing || !hasReadyQueryable}
            onClick={handleManualRefresh}
          >
            <RefreshCw
              size={12}
              className={activeRefreshing ? "account-quota-spin" : undefined}
              aria-hidden="true"
            />
            <span>{activeRefreshing ? "刷新中…" : "刷新"}</span>
          </button>
        </div>

        {hasRemoteTabs && (
          <div
            className="account-quota-tabs"
            role="tablist"
            aria-label="主机环境"
          >
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={tab.key === activeTab.key}
                className="account-quota-tab"
                title={tab.label}
                onClick={() => handleSelectTab(tab)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}

        {enabledProviders.length === 0 ? (
          <div className="account-quota-empty">
            {providers.length > 0
              ? "所有 Provider 均已停用"
              : "暂无 Provider 状态信息"}
          </div>
        ) : activeTab.providers.length === 0 ? (
          <div className="account-quota-empty">
            当前环境暂无已启用的 Provider
          </div>
        ) : !hasTabFetched ? (
          <div className="account-quota-empty">
            {activeRefreshing ? "正在查询最新额度…" : "点击刷新以查看最新额度"}
          </div>
        ) : (
          <div className="provider-usage-list">
            {activeTab.providers.map((provider) => (
              <QuotaCard
                key={provider.id}
                provider={provider}
                displayName={
                  activeTab.isRemote ? stripHostSuffix(provider) : undefined
                }
                usage={usageByProvider[provider.id]}
                now={now}
              />
            ))}
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}

/** Single-provider click-to-open quota indicator kept for direct component reuse. */
export function ProviderUsageIndicator({
  provider,
}: {
  provider: ProviderInfo;
}) {
  const usage = useProvidersStore((state) => state.usage[provider.id]);
  const [now] = useState(Date.now);
  const minAvailable = minAvailableQuota(usage);
  const level =
    minAvailable !== null ? availableQuotaLevel(minAvailable) : undefined;
  const name = provider.displayName || provider.id;
  const status = providerStatuses[provider.status];
  const warning =
    level === "error"
      ? " · 可用额度不足 5%"
      : level === "approval"
        ? " · 可用额度不足 20%"
        : "";

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="sidebar-provider"
          aria-label={`${name} · ${status}${warning}`}
          data-quota-level={level}
        >
          <ProviderDot
            provider={provider.id}
            muted={provider.status !== "ready"}
          />
          <span>{name}</span>
        </button>
      </Popover.Trigger>
      <Popover.Content side="top" align="start" sideOffset={8}>
        <QuotaCard provider={provider} usage={usage} now={now} />
      </Popover.Content>
    </Popover.Root>
  );
}
