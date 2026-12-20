import { useCallback } from "react";
import { isMac } from "../lib/platform";
import { useSettingsStore } from "../stores/settings";
import { en } from "./en";
import { macMessages } from "./macos";
import {
  type Locale,
  type MessageKey,
  type MessageParams,
  normalizeLocale,
  SUPPORTED_LOCALES,
} from "./types";
import { zhCN } from "./zh-CN";

export type { Locale, MessageKey, MessageParams };
export { en, normalizeLocale, SUPPORTED_LOCALES, zhCN };

export const messages: Record<Locale, Record<MessageKey, string>> = {
  "zh-CN": zhCN,
  en,
};

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

/** Replaces `{param}` placeholders in a template string without throwing on missing keys. */
export function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER_RE, (match, name: string) => {
    if (Object.hasOwn(params, name) && params[name] !== undefined) {
      return String(params[name]);
    }
    return match;
  });
}

/** Reads the currently active normalized locale from `useSettingsStore`. */
export function getLocale(): Locale {
  return normalizeLocale(useSettingsStore.getState().settings.locale);
}

/** Translates a message key using the active locale (or an explicit override). */
export function t(
  key: MessageKey,
  params?: MessageParams,
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  const template = messages[locale]?.[key] ?? zhCN[key] ?? String(key);
  if (isMac) {
    const text = macMessages[locale][key] ?? template;
    return interpolate(text.replaceAll("Ctrl+", "⌘"), params);
  }
  return interpolate(template, params);
}

/** Returns both Chinese and English strings for keys to power bilingual search matching. */
export function bilingualTerms(...keys: MessageKey[]): string[] {
  const terms: string[] = [];
  for (const key of keys) {
    terms.push(zhCN[key], en[key]);
  }
  return terms;
}

/** Subscribes a React component to the active normalized locale. */
export function useLocale(): Locale {
  return useSettingsStore((state) => normalizeLocale(state.settings.locale));
}

/** Subscribes a React component to locale changes and returns a memoized `t` function. */
export function useT() {
  const locale = useLocale();
  return useCallback(
    (key: MessageKey, params?: MessageParams) => t(key, params, locale),
    [locale],
  );
}

/** Subscribes a React component to locale changes and returns `{ locale, t }`. */
export function useI18n() {
  const locale = useLocale();
  const translate = useCallback(
    (key: MessageKey, params?: MessageParams) => t(key, params, locale),
    [locale],
  );
  return { locale, t: translate };
}

/** Formats a timestamp as a localized date/time string. */
export function formatDateTime(
  timestampMs: number,
  options?: Intl.DateTimeFormatOptions,
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  return new Intl.DateTimeFormat(locale, options).format(timestampMs);
}

/** Formats a timestamp as a localized 24-hour `HH:mm` clock string. */
export function formatClockTime(
  timestampMs: number,
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(timestampMs);
}

/** Formats a number according to the active locale. */
export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  return new Intl.NumberFormat(locale, options).format(value);
}

/** Formats a past or future timestamp relative to `nowMs` (e.g. "刚刚 / 5 分钟前" or "Just now / 5 minutes ago"). */
export function formatRelativeTime(
  timestampMs: number | null,
  nowMs = Date.now(),
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  if (timestampMs === null) return t("time.unknown", undefined, locale);
  const diffMinutes = Math.trunc((timestampMs - nowMs) / 60_000);
  if (Math.abs(diffMinutes) < 1) return t("time.justNow", undefined, locale);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (Math.abs(diffMinutes) < 60) return rtf.format(diffMinutes, "minute");
  const diffHours = Math.trunc(diffMinutes / 60);
  if (Math.abs(diffHours) < 24) return rtf.format(diffHours, "hour");
  return rtf.format(Math.trunc(diffHours / 24), "day");
}

/** Formats an elapsed duration between two timestamps in a compact localized form. */
export function formatElapsedCompact(
  sinceMs: number,
  nowMs = Date.now(),
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  const seconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (seconds < 60) {
    return t("time.elapsed.seconds", { seconds }, locale);
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return t(
      "time.elapsed.minutesSeconds",
      { minutes, seconds: seconds % 60 },
      locale,
    );
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return t("time.elapsed.hours", { hours }, locale);
  }
  return t("time.elapsed.days", { days: Math.floor(hours / 24) }, locale);
}
