import type { MessageKey } from "./types";

export type ConfigField = "model" | "mode" | "effort";

export interface FieldFailureNotice {
  kind: "fieldFailure";
  agent: string;
  field: ConfigField;
  fieldKey: MessageKey;
  value: string | null;
  detail: string;
}

export interface EffortResetDeferredNotice {
  kind: "effortResetDeferred";
  agent: string;
  field: "effort";
  requested: "default";
}

export interface ControlErrorNotice {
  kind: "controlError";
  agent: string;
  field: null;
  detail: string;
}

export type ParsedConfigWarning =
  | FieldFailureNotice
  | EffortResetDeferredNotice
  | ControlErrorNotice;

export interface EffortBudgetMappingNotice {
  kind: "budget";
  agent: string;
  requested: string;
  budget: string;
  raw: string;
}

export interface EffortTierMappingNotice {
  kind: "tier";
  agent: string;
  requested: string;
  observed: string;
  raw: string;
}

export type ParsedEffortMapping =
  | EffortBudgetMappingNotice
  | EffortTierMappingNotice;

type TranslateFn = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string;

/**
 * Protocol-wire field labels emitted by Rust provider adapters (`agy`,
 * `OpenCode`, `Claude Code`, and generic/preset ACP adapters) mapped strictly
 * to i18n `MessageKey`s. Never rendered directly to the UI.
 */
const BACKEND_FIELD_MAP: Record<
  string,
  { field: ConfigField; fieldKey: MessageKey }
> = {
  模型: { field: "model", fieldKey: "info.model" },
  模式: { field: "mode", fieldKey: "info.mode" },
  思考强度: { field: "effort", fieldKey: "info.effort" },
};

const BACKEND_FIELD_FAILURE_RE =
  /^设置 (.+?) (模型|思考强度|模式)(?: `(.+?)`)?\s*失败，[^：:]*[：:]\s*([\s\S]*)$/;

const BACKEND_CONTROL_ERROR_RE = /^(.+?) 控制请求异常[：:]\s*([\s\S]*)$/;

const EFFORT_NOTICE_RE =
  /^(agy|OpenCode|Claude Code) · effort ([^\s→]+) → (.+)$/;
const THINKING_BUDGET_RE = /^max_thinking_tokens=(.+)$/;

const EFFORT_LABEL_KEYS: Record<string, MessageKey> = {
  low: "effort.low",
  medium: "effort.medium",
  high: "effort.high",
  xhigh: "effort.xHigh",
  max: "effort.max",
  default: "common.default",
};

/**
 * Parses backend configuration degradation / failure notices emitted by Rust
 * providers into structured records whose display text is localized via i18n.
 */
export function parseConfigWarning(
  message: string,
): ParsedConfigWarning | null {
  const effortMatch = EFFORT_NOTICE_RE.exec(message);
  if (
    effortMatch &&
    effortMatch[2].toLowerCase() === "default" &&
    effortMatch[3].trim() === "unchanged"
  ) {
    return {
      kind: "effortResetDeferred",
      agent: effortMatch[1],
      field: "effort",
      requested: "default",
    };
  }

  const fieldMatch = BACKEND_FIELD_FAILURE_RE.exec(message);
  if (fieldMatch) {
    const mapped = BACKEND_FIELD_MAP[fieldMatch[2]];
    if (!mapped) return null;
    return {
      kind: "fieldFailure",
      agent: fieldMatch[1],
      field: mapped.field,
      fieldKey: mapped.fieldKey,
      value: fieldMatch[3] ?? null,
      detail: fieldMatch[4].trim(),
    };
  }

  const controlMatch = BACKEND_CONTROL_ERROR_RE.exec(message);
  if (controlMatch) {
    return {
      kind: "controlError",
      agent: controlMatch[1],
      field: null,
      detail: controlMatch[2].trim(),
    };
  }

  return null;
}

/**
 * Parses structured runtime effort mapping notices (such as Claude Code's
 * `max_thinking_tokens` budget translation or OpenCode / agy tier clamping).
 */
export function parseEffortMapping(
  message: string,
): ParsedEffortMapping | null {
  const match = EFFORT_NOTICE_RE.exec(message);
  if (!match) return null;

  const agent = match[1];
  const requested = match[2].toLowerCase();
  const target = match[3].trim();
  if (target === "unchanged") return null;

  const budgetMatch = THINKING_BUDGET_RE.exec(target);
  if (budgetMatch) {
    return {
      kind: "budget",
      agent,
      requested,
      budget: budgetMatch[1],
      raw: message,
    };
  }

  return {
    kind: "tier",
    agent,
    requested,
    observed: target,
    raw: message,
  };
}

/** Formats a parsed config warning using the active locale dictionary. */
export function formatConfigWarning(
  warning: ParsedConfigWarning,
  tr: TranslateFn,
): string {
  if (warning.kind === "effortResetDeferred") {
    return tr("info.resetDeferred", { agent: warning.agent });
  }
  if (warning.kind === "controlError") {
    return tr("info.controlFailure", {
      agent: warning.agent,
      detail: warning.detail,
    });
  }
  if (warning.value !== null) {
    return tr("info.configFailure", {
      agent: warning.agent,
      field: tr(warning.fieldKey),
      value: warning.value,
      detail: warning.detail,
    });
  }
  return tr("info.configFailureNoValue", {
    agent: warning.agent,
    field: tr(warning.fieldKey),
    detail: warning.detail,
  });
}

/** Formats a parsed effort mapping notice using the active locale dictionary. */
export function formatEffortMapping(
  mapping: ParsedEffortMapping,
  tr: TranslateFn,
): string {
  if (mapping.kind === "budget") {
    if (mapping.budget === "null") {
      return tr("info.budgetMappingReset", { agent: mapping.agent });
    }
    const labelKey = EFFORT_LABEL_KEYS[mapping.requested];
    const requestedLabel = labelKey ? tr(labelKey) : mapping.requested;
    return tr("info.budgetMapping", {
      agent: mapping.agent,
      requested: requestedLabel,
      budget: mapping.budget,
    });
  }
  return `${tr("info.lastMapping")} · ${mapping.raw}`;
}
