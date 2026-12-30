import type {
  BotAvatar,
  BotRunStatus,
  BotStepStatus,
  BotVerificationStatus,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  Ban,
  Bot,
  CheckCheck,
  CheckCircle2,
  CircleHelp,
  CircleSlash,
  ClipboardCheck,
  Clock,
  Code2,
  Compass,
  HelpCircle,
  Loader2,
  PauseCircle,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from "lucide-react";
import { useT } from "../../i18n";
import {
  runStatusLabelKey,
  stepStatusLabelKey,
  verificationLabelKey,
} from "./helpers";

/** Safe built-in icon renderer for BotAvatar enum values (never accepts URLs or raw SVG). */
export function BotAvatarIcon({
  avatar,
  size = 16,
  className,
}: {
  avatar: BotAvatar;
  size?: number;
  className?: string;
}) {
  const props = { size, className, "aria-hidden": true as const };
  switch (avatar) {
    case "shield":
      return <Shield {...props} />;
    case "search":
      return <Search {...props} />;
    case "code":
      return <Code2 {...props} />;
    case "wrench":
      return <Wrench {...props} />;
    case "clipboardCheck":
      return <ClipboardCheck {...props} />;
    case "compass":
      return <Compass {...props} />;
    case "sparkles":
      return <Sparkles {...props} />;
    default:
      return <Bot {...props} />;
  }
}

/** Accessible Run status pill combining distinct icon shape, semantic color, and localized text. */
export function BotRunStatusBadge({ status }: { status: BotRunStatus }) {
  const t = useT();
  const label = t(runStatusLabelKey(status));
  let icon = <Clock size={12} aria-hidden="true" />;
  switch (status) {
    case "planning":
    case "executing":
      icon = (
        <Loader2 size={12} className="bots-spin-icon" aria-hidden="true" />
      );
      break;
    case "awaitingPlan":
      icon = <AlertTriangle size={12} aria-hidden="true" />;
      break;
    case "cancelling":
      icon = <PauseCircle size={12} aria-hidden="true" />;
      break;
    case "reconciling":
      icon = <ShieldAlert size={12} aria-hidden="true" />;
      break;
    case "review":
      icon = <CheckCircle2 size={12} aria-hidden="true" />;
      break;
    case "accepted":
      icon = <CheckCheck size={12} aria-hidden="true" />;
      break;
    case "partial":
      icon = <AlertTriangle size={12} aria-hidden="true" />;
      break;
    case "failed":
      icon = <XCircle size={12} aria-hidden="true" />;
      break;
    case "cancelled":
    case "interrupted":
      icon = <CircleSlash size={12} aria-hidden="true" />;
      break;
  }

  return (
    <span className="bots-status-pill" data-run-status={status}>
      {icon}
      <span>{label}</span>
    </span>
  );
}

/** Accessible Step status pill combining distinct icon shape, semantic color, and localized text. */
export function BotStepStatusBadge({ status }: { status: BotStepStatus }) {
  const t = useT();
  const label = t(stepStatusLabelKey(status));
  let icon = <Clock size={12} aria-hidden="true" />;
  switch (status) {
    case "reserved":
    case "preparing":
      icon = <Clock size={12} aria-hidden="true" />;
      break;
    case "running":
      icon = (
        <Loader2 size={12} className="bots-spin-icon" aria-hidden="true" />
      );
      break;
    case "waitingApproval":
      icon = <AlertTriangle size={12} aria-hidden="true" />;
      break;
    case "waitingQuestion":
      icon = <CircleHelp size={12} aria-hidden="true" />;
      break;
    case "cancelling":
      icon = <PauseCircle size={12} aria-hidden="true" />;
      break;
    case "reconciling":
      icon = <ShieldAlert size={12} aria-hidden="true" />;
      break;
    case "completed":
      icon = <CheckCircle2 size={12} aria-hidden="true" />;
      break;
    case "incomplete":
      icon = <AlertTriangle size={12} aria-hidden="true" />;
      break;
    case "failed":
      icon = <XCircle size={12} aria-hidden="true" />;
      break;
    case "cancelled":
    case "interrupted":
      icon = <CircleSlash size={12} aria-hidden="true" />;
      break;
    case "blocked":
      icon = <Ban size={12} aria-hidden="true" />;
      break;
  }

  return (
    <span className="bots-status-pill" data-step-status={status}>
      {icon}
      <span>{label}</span>
    </span>
  );
}

/** Explicit verification evidence badge; defaults to Unverified unless proven by real check evidence. */
export function BotVerificationBadge({
  status,
  hasEvidence,
}: {
  status: BotVerificationStatus;
  hasEvidence?: boolean;
}) {
  const t = useT();
  const effective: BotVerificationStatus =
    status === "passed" && hasEvidence === false ? "unverified" : status;
  const label = t(verificationLabelKey(effective));
  const icon =
    effective === "passed" ? (
      <ShieldCheck size={12} aria-hidden="true" />
    ) : effective === "failed" ? (
      <ShieldAlert size={12} aria-hidden="true" />
    ) : (
      <HelpCircle size={12} aria-hidden="true" />
    );

  return (
    <span className="bots-verification-pill" data-verification={effective}>
      {icon}
      <span>{label}</span>
    </span>
  );
}
