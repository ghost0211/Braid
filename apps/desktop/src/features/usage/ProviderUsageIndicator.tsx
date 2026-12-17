import type { ProviderInfo, ProviderUsage } from "@braid/protocol-ts";
import { BarChart3, Gauge, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Popover, ProviderDot, Tooltip } from "../../components/ui";
import {
  formatClockTime,
  formatNumber,
  type Locale,
  t,
  useI18n,
  useT,
} from "../../i18n";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useUiStore } from "../../stores/ui";
import { useProviderConfigsStore } from "../settings/provider-meta";
import {
  canQueryUsage,
  isQuotaProviderEnabled,
  useManualProviderUsageRefresh,
} from "./useProviderUsageRefresh";
import "./usage.css";
import "./usage-dashboard.css";

const LOCAL_TAB_KEY = "local";

const providerStatuses = {
  get ready() {
    return t("status.provider.readyShort");
  },
  get notInstalled() {
    return t("status.provider.notInstalled");
  },
  get notLoggedIn() {
    return t("status.provider.notLoggedIn");
  },
  get error() {
    return t("status.provider.error");
  },
  get checking() {
    return t("status.provider.checking");
  },
};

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
  if (provider.id.endsWith(":opencode")) return "OpenCode";
  if (provider.id.endsWith(":pi")) return "Pi";
  return raw || provider.id;
}

function resetCountdown(resetsAt: number, now: number, locale?: Locale) {
  const remainingMinutes = Math.ceil((resetsAt - now) / 60_000);
  if (remainingMinutes <= 0)
    return t("usage.quota.resetReached", undefined, locale);
  const days = Math.floor(remainingMinutes / 1440);
  const hours = Math.floor(remainingMinutes / 60) % 24;
  const minutes = remainingMinutes % 60;
  const parts = [
    days && t("time.unit.day", { count: days }, locale),
    hours && t("time.unit.hour", { count: hours }, locale),
    !days && minutes && t("time.unit.minute", { count: minutes }, locale),
  ].filter(Boolean);
  return t("usage.quota.resetsIn", { parts: parts.join(" ") }, locale);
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
  const { locale, t: tr } = useI18n();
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
                      {tr("usage.quota.used", {
                        percent: formatNumber(
                          100 - available,
                          { maximumFractionDigits: 1 },
                          locale,
                        ),
                      })}
                      {" · "}
                      <span>
                        {tr("usage.quota.available", {
                          percent: formatNumber(
                            available,
                            { maximumFractionDigits: 1 },
                            locale,
                          ),
                        })}
                      </span>
                    </span>
                  ) : item.detail ? (
                    <span className="provider-quota-value">{item.detail}</span>
                  ) : null}
                </div>
                {available !== null && (
                  <progress
                    aria-label={tr("usage.quota.progressAria", {
                      label: item.label,
                    })}
                    max={100}
                    value={available}
                    data-quota-level={level}
                  />
                )}
                {item.resetsAt !== null && (
                  <div className="provider-quota-reset">
                    {resetCountdown(item.resetsAt, now, locale)}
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
          <div className="provider-usage-detail">
            {tr("usage.quota.noOfficialQuota")}
          </div>
        )}
      {isReady &&
        items.length === 0 &&
        provider.capabilities.usage &&
        !hasSnapshot && (
          <div className="provider-usage-detail">
            {tr("usage.quota.clickToRefresh")}
          </div>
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
  const { locale, t: tr } = useI18n();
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
        label: tr("usage.quota.localTab"),
        isRemote: false,
        providers: sortTabProviders(localProviders, usageByProvider),
      },
      ...remoteTabs,
    ];
  }, [enabledProviders, sshHosts, usageByProvider, tr]);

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
      <Tooltip content={tr("usage.quota.title")} side="right">
        <Popover.Trigger asChild>
          <button
            type="button"
            className="app-rail-btn"
            aria-label={tr("usage.quota.title")}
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
            <span className="account-quota-title">
              {tr("usage.quota.title")}
            </span>
            <span className="account-quota-updated">
              {latestFetchedAt !== null
                ? tr("usage.quota.updatedAt", {
                    time: formatClockTime(latestFetchedAt, locale),
                  })
                : activeRefreshing
                  ? tr("common.refreshing")
                  : tr("usage.quota.openAutoRefresh")}
            </span>
          </div>
          <button
            type="button"
            className="account-quota-refresh"
            aria-label={tr("usage.quota.refreshAria")}
            disabled={activeRefreshing || !hasReadyQueryable}
            onClick={handleManualRefresh}
          >
            <RefreshCw
              size={12}
              className={activeRefreshing ? "account-quota-spin" : undefined}
              aria-hidden="true"
            />
            <span>
              {activeRefreshing
                ? tr("common.refreshing")
                : tr("common.refresh")}
            </span>
          </button>
        </div>

        {hasRemoteTabs && (
          <div
            className="account-quota-tabs"
            role="tablist"
            aria-label={tr("usage.quota.hostsAria")}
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
              ? tr("usage.quota.allDisabled")
              : tr("usage.quota.noProviders")}
          </div>
        ) : activeTab.providers.length === 0 ? (
          <div className="account-quota-empty">
            {tr("usage.quota.noEnabledInEnv")}
          </div>
        ) : !hasTabFetched ? (
          <div className="account-quota-empty">
            {activeRefreshing
              ? tr("usage.quota.querying")
              : tr("usage.quota.clickToView")}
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

        <div className="account-quota-footer">
          <button
            type="button"
            className="account-quota-dashboard-btn"
            onClick={() => {
              setOpen(false);
              useUiStore.getState().openUsage();
            }}
          >
            <BarChart3 size={13} aria-hidden="true" />
            <span>{tr("usage.quota.openDashboard")}</span>
          </button>
        </div>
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
  const tr = useT();
  const usage = useProvidersStore((state) => state.usage[provider.id]);
  const [now] = useState(Date.now);
  const minAvailable = minAvailableQuota(usage);
  const level =
    minAvailable !== null ? availableQuotaLevel(minAvailable) : undefined;
  const name = provider.displayName || provider.id;
  const status = providerStatuses[provider.status];
  const warning =
    level === "error"
      ? tr("usage.quota.lowWarning5")
      : level === "approval"
        ? tr("usage.quota.lowWarning20")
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
