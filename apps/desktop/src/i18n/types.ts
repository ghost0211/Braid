import type { zhCN } from "./zh-CN";

export type Locale = "zh-CN" | "en";

export const SUPPORTED_LOCALES: readonly Locale[] = ["zh-CN", "en"];

export type MessageKey = keyof typeof zhCN;

export type MessageParams = Record<string, string | number>;

/**
 * Normalizes any BCP-47 locale tag or setting value into a supported Braid locale.
 * Any English tag (`en`, `en-US`, `en-GB`, `en_US`, etc.) maps to `"en"`;
 * all other values fall back to `"zh-CN"`.
 */
export function normalizeLocale(value: string | null | undefined): Locale {
  if (!value) return "zh-CN";
  const normalized = value.trim().toLowerCase().replaceAll("_", "-");
  if (normalized === "en" || normalized.startsWith("en-")) {
    return "en";
  }
  return "zh-CN";
}
