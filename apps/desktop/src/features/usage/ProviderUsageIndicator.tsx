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
      <strong>{provider.displayName || provider.id}</strong>
      <div>
        {providerStatuses[provider.status]}
        {provider.version && ` · ${provider.version}`}
      </div>
      {provider.statusDetail && <div>{provider.statusDetail}</div>}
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
        <div>暂无配额数据</div>
      )}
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
  const maxUsed = (usage?.items ?? []).reduce(
    (max, item) => Math.max(max, item.usedPercent ?? 0),
    0,
  );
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
