import type {
  ApprovalPolicy,
  Effort,
  ModelInfo,
  ProviderId,
  ProviderInfo,
} from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { api } from "../../lib/ipc";

export const effortLabels: Record<Effort, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xHigh: "很高",
  max: "最高",
};

export const effortShortLabels: Record<Effort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xHigh: "XHigh",
  max: "Max",
};

export const approvalLabels: Record<ApprovalPolicy, string> = {
  ask: "帮我批准",
  autoEdit: "自动编辑",
  fullAuto: "全自动",
};

export const approvalOptions = Object.entries(approvalLabels).map(
  ([value, label]) => ({ value: value as ApprovalPolicy, label }),
);

export function providerLabel(provider: ProviderInfo) {
  if (provider.id === "agy") return "agy";
  if (provider.id === "claude") return "Claude";
  return provider.displayName;
}

export function providerUnavailable(provider: ProviderInfo) {
  const labels = {
    notInstalled: "未安装",
    notLoggedIn: "未登录",
    error: "检测失败",
    checking: "检测中",
  };
  if (provider.status === "ready") return undefined;
  const status = labels[provider.status];
  return provider.statusDetail ? `${status}。${provider.statusDetail}` : status;
}

const emptyModels: ModelInfo[] = [];

export function useProviderModels(providerId?: ProviderId) {
  const [result, setResult] = useState<{
    providerId: ProviderId;
    models: ModelInfo[];
    failed?: boolean;
  }>();
  useEffect(() => {
    if (!providerId) return;
    let active = true;
    void api.providerModels(providerId).then(
      (models) => {
        if (active) setResult({ providerId, models });
      },
      () => {
        if (active)
          setResult({ providerId, models: emptyModels, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [providerId]);

  return {
    models:
      result?.providerId === providerId
        ? (result?.models ?? emptyModels)
        : emptyModels,
    failed: result?.providerId === providerId && result?.failed,
  };
}
