import type { PermissionKind, PermissionOption } from "@braid/protocol-ts";
import { t } from "../../i18n";

export type ApprovalShortcutKey = "Y" | "A" | "N";

const KEY_TO_KIND: Record<string, PermissionKind> = {
  y: "allowOnce",
  a: "allowAlways",
  n: "rejectOnce",
};

const KIND_TO_KEY: Partial<Record<PermissionKind, ApprovalShortcutKey>> = {
  allowOnce: "Y",
  allowAlways: "A",
  rejectOnce: "N",
};

/** Maps a protocol permission kind to its single-key shortcut hint, if any. */
export function shortcutKeyForKind(
  kind: PermissionKind,
): ApprovalShortcutKey | null {
  return KIND_TO_KEY[kind] ?? null;
}

/**
 * Returns the first option matching the shortcut key (Y / A / N).
 * Returns null when the key is unmapped or the agent did not offer that kind.
 */
export function resolveShortcutOption(
  options: readonly PermissionOption[],
  key: string,
): PermissionOption | null {
  const kind = KEY_TO_KIND[key.toLowerCase()];
  if (!kind) return null;
  return options.find((option) => option.kind === kind) ?? null;
}

/**
 * Assigns shortcut badges so each Y / A / N key is shown on at most one option
 * matching the first occurrence of its PermissionKind.
 */
export function shortcutHintsForOptions(
  options: readonly PermissionOption[],
): Map<string, ApprovalShortcutKey> {
  const hints = new Map<string, ApprovalShortcutKey>();
  const assignedKinds = new Set<PermissionKind>();
  for (const option of options) {
    const shortcut = shortcutKeyForKind(option.kind);
    if (!shortcut || assignedKinds.has(option.kind)) continue;
    assignedKinds.add(option.kind);
    hints.set(option.id, shortcut);
  }
  return hints;
}

/** Returns true when a keyboard event originates from a text-editing control. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Resolves an approval option from a keyboard event, ignoring modified keys,
 * IME composition, repeated keydown events, and text-editing targets.
 */
export function matchApprovalShortcutEvent(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "ctrlKey"
    | "metaKey"
    | "altKey"
    | "isComposing"
    | "repeat"
    | "target"
  >,
  options: readonly PermissionOption[],
): PermissionOption | null {
  if (
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.isComposing ||
    event.repeat
  ) {
    return null;
  }
  if (isEditableTarget(event.target)) return null;
  return resolveShortcutOption(options, event.key);
}

/** Fallback display label when an option omits a custom label. */
export function fallbackOptionLabel(kind: PermissionKind): string {
  switch (kind) {
    case "allowOnce":
      return t("approvals.option.allowOnce");
    case "allowAlways":
      return t("approvals.option.allowAlways");
    case "rejectOnce":
      return t("approvals.option.rejectOnce");
    case "rejectAlways":
      return t("approvals.option.rejectAlways");
  }
}

/** Formats the resolved status line for a completed approval item. */
export function formatResolutionLabel(
  options: readonly PermissionOption[],
  optionId: string,
): string {
  const option = options.find((candidate) => candidate.id === optionId);
  switch (option?.kind) {
    case "allowOnce":
      return t("approvals.resolved.allowOnce");
    case "allowAlways":
      return t("approvals.resolved.allowAlways");
    case "rejectOnce":
      return t("approvals.resolved.rejectOnce");
    case "rejectAlways":
      return t("approvals.resolved.rejectAlways");
    default:
      return option?.label || optionId;
  }
}
