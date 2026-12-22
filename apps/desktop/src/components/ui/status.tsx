import type { ProviderId, TaskStatus } from "@braid/protocol-ts";
import {
  Circle,
  CircleDashed,
  CircleMinus,
  Clock3,
  Triangle,
  X,
} from "lucide-react";
import {
  providerToSkinIconSlot,
  SkinIcon,
} from "../../features/skins/SkinIcon";
import { t, useT } from "../../i18n";
import { useSkinsStore } from "../../stores/skins";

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
  const customRunningIcon = useSkinsStore(
    (state) => state.iconAssets.statusRunning,
  );
  const runningEffect = useSkinsStore((state) => state.runningEffect);
  const kind = status === "idle" && unread ? "unread" : status;
  const Glyph =
    kind === "running" || kind === "unread" ? null : statusGlyphs[kind];
  const showCustomRunning = kind === "running" && Boolean(customRunningIcon);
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
      data-running-effect={kind === "running" ? runningEffect : undefined}
      data-running-custom={showCustomRunning ? "true" : undefined}
    >
      {showCustomRunning ? (
        <SkinIcon slot="statusRunning" size={13} />
      ) : Glyph ? (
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
  const slot = providerToSkinIconSlot(provider);
  const customIcon = useSkinsStore((state) => state.iconAssets[slot]);
  if (customIcon) {
    const customProps = {
      className: "ui-provider-dot ui-provider-dot--custom",
      "data-provider": provider,
      "data-muted": muted || undefined,
    };
    return label ? (
      <span {...customProps} role="img" aria-label={label}>
        <SkinIcon slot={slot} size={13} />
      </span>
    ) : (
      <span {...customProps} aria-hidden="true">
        <SkinIcon slot={slot} size={13} />
      </span>
    );
  }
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
