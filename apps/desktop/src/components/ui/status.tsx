import type { ProviderId, TaskStatus } from "@braid/protocol-ts";
import {
  Circle,
  CircleDashed,
  CircleMinus,
  Clock3,
  Triangle,
  X,
} from "lucide-react";
import { t, useT } from "../../i18n";

export const taskStatusLabels: Record<TaskStatus, string> = {
  get idle() {
    return t("status.task.idle");
  },
  get starting() {
    return t("status.task.starting");
  },
  get running() {
    return t("status.task.running");
  },
  get awaitingApproval() {
    return t("status.task.awaitingApproval");
  },
  get failed() {
    return t("status.task.failed");
  },
  get cancelled() {
    return t("status.task.cancelled");
  },
  get disconnected() {
    return t("status.task.disconnected");
  },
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
  const tr = useT();
  const kind = status === "idle" && unread ? "unread" : status;
  const Glyph =
    kind === "running" || kind === "unread" ? null : statusGlyphs[kind];
  return (
    <span
      role="img"
      aria-label={
        kind === "unread"
          ? tr("status.task.unread")
          : tr(`status.task.${status}`)
      }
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
