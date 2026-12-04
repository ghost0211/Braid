import type { ProviderId, TaskStatus } from "@braid/protocol-ts";
import {
  Circle,
  CircleDashed,
  CircleMinus,
  Clock3,
  Triangle,
  X,
} from "lucide-react";

export const taskStatusLabels: Record<TaskStatus, string> = {
  idle: "空闲",
  starting: "启动中",
  running: "运行中",
  awaitingApproval: "待审批",
  failed: "失败",
  cancelled: "已取消",
  disconnected: "已断开",
};

const statusGlyphs = {
  idle: Circle,
  starting: Clock3,
  awaitingApproval: Triangle,
  failed: X,
  cancelled: CircleMinus,
  disconnected: CircleDashed,
};

/** Shows the protocol status, with an unread marker for an idle completed task. */
export function StatusIcon({
  status,
  unread = false,
}: {
  status: TaskStatus;
  unread?: boolean;
}) {
  const kind = status === "idle" && unread ? "unread" : status;
  const Glyph =
    kind === "running" || kind === "unread" ? null : statusGlyphs[kind];
  return (
    <span
      role="img"
      aria-label={kind === "unread" ? "未读完成" : taskStatusLabels[status]}
      className="ui-status"
      data-status={kind}
    >
      {Glyph ? (
        <Glyph size={kind === "idle" ? 11 : 13} aria-hidden="true" />
      ) : (
        <span aria-hidden="true" />
      )}
    </span>
  );
}

/** Identifies a provider without relying on its display name spelling. */
export function ProviderDot({
  provider,
  label,
  muted = false,
}: {
  provider: ProviderId;
  label?: string;
  muted?: boolean;
}) {
  const props = {
    className: "ui-provider-dot",
    "data-provider": provider,
    "data-muted": muted || undefined,
  };
  return label ? (
    <span {...props} role="img" aria-label={label} />
  ) : (
    <span {...props} aria-hidden="true" />
  );
}
