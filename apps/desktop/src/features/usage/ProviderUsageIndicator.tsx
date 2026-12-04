import type { ProviderInfo, ProviderUsage } from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { ProviderDot, Tooltip } from "../../components/ui";
import { useProvidersStore } from "../../stores/providers";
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
    minutes && `${minutes} 分钟`,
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
}: {
  provider: ProviderInfo;
  usage: ProviderUsage | null | undefined;
}) {
  const [now, setNow] = useState(Date.now);
  const hasReset = usage?.items.some((item) => item.resetsAt !== null);
  useEffect(() => {
    if (!hasReset) return;
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [hasReset]);

  return (
    <div className="provider-usage-card">
      <div className="provider-usage-head">
        <ProviderDot
          provider={provider.id}
          muted={provider.status !== "ready"}
        />
        <strong>{provider.displayName || provider.id}</strong>
        <span className="provider-usage-status">
          {providerStatuses[provider.status]}
          {provider.version && ` · ${provider.version}`}
        </span>
      </div>
      {provider.statusDetail && (
        <div className="provider-usage-detail">{provider.statusDetail}</div>
      )}
      {usage?.items.map((item) => {
        const percent = item.usedPercent;
        return (
          <div className="provider-quota" key={item.label}>
            <div className="provider-quota-heading">
              <span>{item.label}</span>
              {percent !== null && (
                <span>已用 {percentFormat.format(percent)}%</span>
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
            {item.detail && <div>{item.detail}</div>}
            {item.resetsAt !== null && (
              <div>{resetCountdown(item.resetsAt, now)}</div>
            )}
          </div>
        );
      })}
      {provider.capabilities.usage && !usage?.items.length && (
        <div className="provider-usage-detail">暂无配额数据</div>
      )}
    </div>
  );
}

function AllProvidersQuotaCard({
  providers,
  usageByProvider,
  activeProviderId,
}: {
  providers: readonly ProviderInfo[];
  usageByProvider: Record<string, ProviderUsage | null | undefined>;
  activeProviderId?: string;
}) {
  const ordered = [...providers].sort((a, b) => {
    if (a.id === activeProviderId) return -1;
    if (b.id === activeProviderId) return 1;
    return 0;
  });

  if (ordered.length === 0) {
    return <div className="provider-usage-card">暂无 Provider 状态信息</div>;
  }

  return (
    <div className="provider-usage-list">
      {ordered.map((provider) => (
        <QuotaCard
          key={provider.id}
          provider={provider}
          usage={usageByProvider[provider.id]}
        />
      ))}
    </div>
  );
}

/** Shows provider status and the highest quota level across its buckets. */
export function ProviderUsageIndicator({
  provider,
}: {
  provider: ProviderInfo;
}) {
  const usage = useProvidersStore((state) => state.usage[provider.id]);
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
    <Tooltip
      content={<QuotaCard provider={provider} usage={usage} />}
      side="top"
    >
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
    </Tooltip>
  );
}

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** Compact micro-ring indicator for the composer bar; hovering reveals all providers and quotas. */
export function ProviderUsageRing({
  activeProviderId,
}: {
  activeProviderId?: string;
}) {
  const providers = useProvidersStore((state) => state.providers);
  const usageByProvider = useProvidersStore((state) => state.usage);

  const activeProvider =
    providers.find((provider) => provider.id === activeProviderId) ??
    providers.find((provider) => provider.status === "ready") ??
    providers[0];
  const activeUsage = activeProvider
    ? usageByProvider[activeProvider.id]
    : null;
  const maxUsed = activeUsage
    ? maxProviderUsage(activeUsage)
    : providers.reduce(
        (max, provider) =>
          Math.max(max, maxProviderUsage(usageByProvider[provider.id])),
        0,
      );
  const clamped = Math.max(0, Math.min(100, maxUsed));
  const dashOffset =
    RING_CIRCUMFERENCE * (1 - (clamped > 0 ? Math.max(clamped, 6) : 0) / 100);
  const level = quotaLevel(maxUsed);
  const activeName =
    activeProvider?.displayName || activeProvider?.id || "Provider";
  const activeStatus = activeProvider
    ? providerStatuses[activeProvider.status]
    : "未知";
  const warning =
    level === "error"
      ? " · 配额已达 95%"
      : level === "approval"
        ? " · 配额已达 80%"
        : "";

  return (
    <Tooltip
      content={
        <AllProvidersQuotaCard
          providers={providers}
          usageByProvider={usageByProvider}
          activeProviderId={activeProvider?.id}
        />
      }
      side="top"
    >
      <button
        type="button"
        className="composer-quota-ring"
        aria-label={`${activeName} · ${activeStatus}${warning}`}
        data-quota-level={level}
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <circle
            className="composer-quota-track"
            cx="8"
            cy="8"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="1.6"
          />
          <circle
            className="composer-quota-fill"
            cx="8"
            cy="8"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 8 8)"
          />
        </svg>
      </button>
    </Tooltip>
  );
}
