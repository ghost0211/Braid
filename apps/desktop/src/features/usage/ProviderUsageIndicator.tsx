import type { ProviderInfo, ProviderUsage } from "@braid/protocol-ts";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Popover, ProviderDot } from "../../components/ui";
import { useProvidersStore } from "../../stores/providers";
import { useManualProviderUsageRefresh } from "./useProviderUsageRefresh";
import "./usage.css";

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

function quotaLevel(percent: number) {
  if (percent >= 95) return "error";
  if (percent >= 80) return "approval";
  return undefined;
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

function maxProviderUsage(usage: ProviderUsage | null | undefined): number {
  return (usage?.items ?? []).reduce(
    (max, item) => Math.max(max, item.usedPercent ?? 0),
    0,
  );
}

function QuotaCard({
  provider,
  usage,
  now,
}: {
  provider: ProviderInfo;
  usage: ProviderUsage | null | undefined;
  now: number;
}) {
  const items = usage?.items ?? [];
  const isReady = provider.status === "ready";
  const hasSnapshot = usage !== undefined;

  return (
    <div className="provider-usage-card">
      <div className="provider-usage-head">
        <ProviderDot provider={provider.id} muted={!isReady} />
        <strong>{provider.displayName || provider.id}</strong>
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
            const percent = item.usedPercent;
            return (
              <div className="provider-quota" key={item.label}>
                <div className="provider-quota-heading">
                  <span className="provider-quota-label">{item.label}</span>
                  {percent !== null && (
                    <span
                      className="provider-quota-pct"
                      data-quota-level={quotaLevel(percent)}
                    >
                      已用 {percentFormat.format(percent)}%
                    </span>
                  )}
                </div>
                {percent !== null && (
                  <progress
                    aria-label={`${item.label}已用额度`}
                    max={100}
                    value={percent}
                    data-quota-level={quotaLevel(percent)}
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

const RAIL_RING_RADIUS = 6.5;
const RAIL_RING_CIRCUMFERENCE = 2 * Math.PI * RAIL_RING_RADIUS;

/**
 * Click-to-open account quota ring mounted at the bottom of the left 48px icon rail.
 * Never triggers background polling; users click "刷新" inside the popover to query providers.
 */
export function AccountQuotaRing() {
  const providers = useProvidersStore((state) => state.providers);
  const usageByProvider = useProvidersStore((state) => state.usage);
  const { refreshing, lastRefreshedAt, refreshAll } =
    useManualProviderUsageRefresh();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);

  const fetchedEntries = Object.values(usageByProvider);
  const hasAnyFetched = fetchedEntries.length > 0 || lastRefreshedAt !== null;
  const hasAnyItems = fetchedEntries.some(
    (entry) => (entry?.items.length ?? 0) > 0,
  );
  const latestFetchedAt = fetchedEntries.reduce<number | null>(
    (latest, cur) => {
      if (!cur) return latest;
      return latest === null || cur.fetchedAt > latest ? cur.fetchedAt : latest;
    },
    lastRefreshedAt,
  );

  useEffect(() => {
    if (!open || !hasAnyItems) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [open, hasAnyItems]);

  const maxUsed = providers.reduce(
    (max, provider) =>
      Math.max(max, maxProviderUsage(usageByProvider[provider.id])),
    0,
  );
  const clamped = hasAnyItems ? Math.max(0, Math.min(100, maxUsed)) : 0;
  const dashOffset =
    RAIL_RING_CIRCUMFERENCE *
    (1 - (clamped > 0 ? Math.max(clamped, 6) : 0) / 100);
  const level = hasAnyItems ? quotaLevel(maxUsed) : undefined;
  const warning =
    level === "error"
      ? " · 配额已达 95%"
      : level === "approval"
        ? " · 配额已达 80%"
        : "";

  const visibleProviders = [...providers].sort((a, b) => {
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

  const hasReadyQueryable = providers.some(
    (provider) => provider.status === "ready" && provider.capabilities.usage,
  );

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="app-rail-btn rail-quota-btn"
          aria-label={`账号额度${warning}`}
          data-active={open || undefined}
          data-quota-level={level}
          data-has-usage={hasAnyItems || undefined}
        >
          <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
            <circle
              className="rail-quota-track"
              cx="9"
              cy="9"
              r={RAIL_RING_RADIUS}
              fill="none"
              strokeWidth="1.75"
            />
            {hasAnyItems && (
              <circle
                className="rail-quota-fill"
                cx="9"
                cy="9"
                r={RAIL_RING_RADIUS}
                fill="none"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeDasharray={RAIL_RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 9 9)"
              />
            )}
          </svg>
        </button>
      </Popover.Trigger>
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
                : "手动刷新"}
            </span>
          </div>
          <button
            type="button"
            className="account-quota-refresh"
            aria-label="刷新账号额度"
            disabled={refreshing || !hasReadyQueryable}
            onClick={() => void refreshAll()}
          >
            <RefreshCw
              size={12}
              className={refreshing ? "account-quota-spin" : undefined}
              aria-hidden="true"
            />
            <span>{refreshing ? "刷新中…" : "刷新"}</span>
          </button>
        </div>

        {!hasAnyFetched ? (
          <div className="account-quota-empty">
            点击刷新以查看各厂商最新额度
          </div>
        ) : visibleProviders.length === 0 ? (
          <div className="account-quota-empty">暂无 Provider 状态信息</div>
        ) : (
          <div className="provider-usage-list">
            {visibleProviders.map((provider) => (
              <QuotaCard
                key={provider.id}
                provider={provider}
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
  const maxUsed = maxProviderUsage(usage);
  const level = quotaLevel(maxUsed);
  const name = provider.displayName || provider.id;
  const status = providerStatuses[provider.status];
  const warning =
    level === "error"
      ? " · 配额已达 95%"
      : level === "approval"
        ? " · 配额已达 80%"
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
