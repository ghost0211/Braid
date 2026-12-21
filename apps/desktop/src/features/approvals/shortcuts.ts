import type { PermissionKind, PermissionOption } from "@braid/protocol-ts";
import { type Locale, t } from "../../i18n";

export type ApprovalShortcutKey = "Y" | "A" | "N";

/** Default global shortcut for jumping to the next task needing attention. */
export const NEXT_ATTENTION_SHORTCUT = "Alt+Shift+N";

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

/**
 * Matches the default `Alt+Shift+N` jump-to-next-attention shortcut while
 * ignoring Ctrl/Meta modifiers, IME composition, repeats, and editable targets.
 */
export function matchNextAttentionShortcutEvent(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "code"
    | "ctrlKey"
    | "metaKey"
    | "altKey"
    | "shiftKey"
    | "isComposing"
    | "repeat"
    | "target"
  >,
): boolean {
  if (
    event.ctrlKey ||
    event.metaKey ||
    !event.altKey ||
    !event.shiftKey ||
    event.isComposing ||
    event.repeat
  ) {
    return false;
  }
  if (isEditableTarget(event.target)) return false;
  return event.key.toLowerCase() === "n" || event.code === "KeyN";
}

const GENERIC_ALLOW_SHORT = new Set([
  "allow",
  "approve",
  "yes",
  "permit",
  "accept",
]);
const GENERIC_ALLOW_ONCE = new Set(["allow once", "approve once"]);
const GENERIC_ALLOW_ALWAYS = new Set([
  "allow always",
  "always allow",
  "approve always",
  "always",
]);
const GENERIC_DENY_SHORT = new Set(["deny", "decline", "no"]);
const GENERIC_REJECT_ONCE = new Set(["reject", "reject once"]);
const GENERIC_REJECT_ALWAYS = new Set([
  "reject always",
  "always reject",
  "always deny",
  "deny always",
  "never",
]);

/** Fallback display label when an option omits a custom label. */
export function fallbackOptionLabel(
  kind: PermissionKind,
  locale?: Locale,
): string {
  switch (kind) {
    case "allowOnce":
      return t("approvals.option.allowOnce", undefined, locale);
    case "allowAlways":
      return t("approvals.option.allowAlways", undefined, locale);
    case "rejectOnce":
      return t("approvals.option.rejectOnce", undefined, locale);
    case "rejectAlways":
      return t("approvals.option.rejectAlways", undefined, locale);
  }
}

/**
 * Localizes standard protocol option labels (such as "Allow" / "Deny" / "Always Allow")
 * while preserving genuinely custom agent-supplied option labels.
 */
export function localizeOptionLabel(
  option: Pick<PermissionOption, "kind" | "label">,
  locale?: Locale,
): string {
  const raw = option.label.trim();
  if (!raw) return fallbackOptionLabel(option.kind, locale);
  const normalized = raw
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();
  switch (option.kind) {
    case "allowOnce":
      if (GENERIC_ALLOW_SHORT.has(normalized)) {
        return t("approvals.option.allow", undefined, locale);
      }
      if (GENERIC_ALLOW_ONCE.has(normalized)) {
        return t("approvals.option.allowOnce", undefined, locale);
      }
      return raw;
    case "allowAlways":
      if (GENERIC_ALLOW_ALWAYS.has(normalized)) {
        return t("approvals.option.allowAlways", undefined, locale);
      }
      return raw;
    case "rejectOnce":
      if (GENERIC_DENY_SHORT.has(normalized)) {
        return t("approvals.option.deny", undefined, locale);
      }
      if (GENERIC_REJECT_ONCE.has(normalized)) {
        return t("approvals.option.rejectOnce", undefined, locale);
      }
      return raw;
    case "rejectAlways":
      if (GENERIC_REJECT_ALWAYS.has(normalized)) {
        return t("approvals.option.rejectAlways", undefined, locale);
      }
      return raw;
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
