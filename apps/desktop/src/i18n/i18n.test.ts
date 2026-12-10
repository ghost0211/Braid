import type { ScheduledTask } from "@braid/protocol-ts";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  buildTurnTimelineGroups,
  formatTurnDateTime,
} from "../features/conversation/turn-timeline";
import {
  formatNextRunRelative,
  formatRepeatSummary,
} from "../features/schedules/templates";
import { filterSettingsCategories } from "../features/settings/SettingsNav";
import {
  buildShortcutList,
  filterShortcuts,
} from "../features/settings/shortcuts-data";
import { bindAppearance, useSettingsStore } from "../stores/settings";
import {
  en,
  formatElapsedCompact,
  formatRelativeTime,
  interpolate,
  normalizeLocale,
  t,
  zhCN,
} from "./index";

const CJK_RE = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

/**
 * Explicit, centralized whitelist of English dictionary entries allowed to
 * contain Chinese characters (strictly language autonyms and bilingual
 * anti-lost language signposts).
 */
const EN_CJK_AUTONYM_WHITELIST: ReadonlySet<string> = new Set([
  "common.language.zhCN", // Language self-name "简体中文" shown in the language picker.
  "settings.general.locale", // Bilingual signpost "Interface Language / 语言" so users can always find the language setting back.
]);

/**
 * Explicit, centralized whitelist of non-UI CJK patterns in source code
 * (strictly protocol / backend string parsers, never user-facing UI labels).
 */
const SOURCE_CJK_WHITELIST: ReadonlyArray<{
  file: string;
  pattern: RegExp;
  reason: string;
}> = [
  {
    file: "features/approvals/detail.ts",
    pattern: /COMMAND_TITLE_RE|运行命令\|执行命令\|执行\|运行/,
    reason:
      "Regex parsing protocol command titles emitted by Codex / Rust provider adapters.",
  },
];

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER_RE)].map((match) => match[1]).sort();
}

function stripComments(source: string): string {
  // Replace block comments while keeping line numbers intact.
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, (block) =>
    block.replace(/[^\n]/g, " "),
  );
  // Strip single-line comments (only when not inside a URL like https://).
  return withoutBlock.replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

const uiSourceFiles = import.meta.glob<string>(
  [
    "../app/**/*.{ts,tsx}",
    "../components/**/*.{ts,tsx}",
    "../features/**/*.{ts,tsx}",
    "../stores/**/*.{ts,tsx}",
    "!**/*.test.{ts,tsx}",
  ],
  { query: "?raw", import: "default", eager: true },
);

describe("i18n dictionaries and static zero-leakage gate", () => {
  test("zh-CN and en dictionaries have 100% identical key sets and non-empty values", () => {
    const zhKeys = Object.keys(zhCN).sort();
    const enKeys = Object.keys(en).sort();
    expect(enKeys).toEqual(zhKeys);

    for (const key of zhKeys) {
      const zhVal = zhCN[key as keyof typeof zhCN];
      const enVal = en[key as keyof typeof en];
      expect(
        zhVal.trim().length,
        `zh-CN["${key}"] must be non-empty`,
      ).toBeGreaterThan(0);
      expect(
        enVal.trim().length,
        `en["${key}"] must be non-empty`,
      ).toBeGreaterThan(0);
    }
  });

  test("zh-CN and en dictionaries have 100% matching {placeholder} sets", () => {
    const mismatches: string[] = [];
    for (const key of Object.keys(zhCN) as Array<keyof typeof zhCN>) {
      const zhVars = extractPlaceholders(zhCN[key]);
      const enVars = extractPlaceholders(en[key]);
      if (JSON.stringify(zhVars) !== JSON.stringify(enVars)) {
        mismatches.push(
          `${key}: zh=${JSON.stringify(zhVars)} vs en=${JSON.stringify(enVars)}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  test("en dictionary contains no stray Chinese characters outside whitelisted autonyms", () => {
    const leaked: string[] = [];
    for (const [key, value] of Object.entries(en)) {
      if (EN_CJK_AUTONYM_WHITELIST.has(key)) continue;
      if (CJK_RE.test(value)) {
        leaked.push(`${key}: ${value}`);
      }
    }
    expect(leaked).toEqual([]);
  });

  test("all non-test UI source files under src/{app,components,features,stores} contain zero untranslated hardcoded Chinese strings", () => {
    const entries = Object.entries(uiSourceFiles).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    expect(entries.length).toBeGreaterThan(50);

    const violations: string[] = [];
    for (const [globPath, raw] of entries) {
      const rel = globPath.replace(/^\.\.\//, "");
      const stripped = stripComments(raw);
      const lines = stripped.split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!CJK_RE.test(line)) continue;
        const allowed = SOURCE_CJK_WHITELIST.some(
          (rule) => rule.file === rel && rule.pattern.test(line),
        );
        if (!allowed) {
          violations.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

describe("i18n runtime, formatting, persistence, and bilingual search", () => {
  let unbindAppearance: (() => void) | undefined;

  beforeEach(async () => {
    localStorage.clear();
    await useSettingsStore.getState().save({ locale: "zh-CN" });
    unbindAppearance = bindAppearance();
  });

  afterEach(async () => {
    unbindAppearance?.();
    unbindAppearance = undefined;
    await useSettingsStore.getState().save({ locale: "zh-CN" });
    localStorage.clear();
  });

  test("normalizeLocale maps English variants to en and falls back to zh-CN", () => {
    expect(normalizeLocale("en")).toBe("en");
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("en_GB")).toBe("en");
    expect(normalizeLocale("EN-au")).toBe("en");
    expect(normalizeLocale("zh-CN")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hans")).toBe("zh-CN");
    expect(normalizeLocale("")).toBe("zh-CN");
    expect(normalizeLocale(null)).toBe("zh-CN");
    expect(normalizeLocale(undefined)).toBe("zh-CN");
    expect(normalizeLocale("fr-FR")).toBe("zh-CN");
  });

  test("interpolate and t safely replace placeholders and preserve missing params without throwing", () => {
    expect(
      interpolate("Hello {name} ({count})", { name: "Braid", count: 3 }),
    ).toBe("Hello Braid (3)");
    expect(interpolate("Missing {foo} stays", {})).toBe("Missing {foo} stays");
    expect(t("sidebar.expandMoreChats", { count: 4 }, "zh-CN")).toBe(
      "展开其余 4 个会话",
    );
    expect(t("sidebar.expandMoreChats", { count: 4 }, "en")).toBe(
      "Show 4 more chats",
    );
  });

  test("switching locale updates document.documentElement.lang and persists in browser mock storage", async () => {
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(t("nav.settings")).toBe("设置");

    await useSettingsStore.getState().setLocale("en");
    expect(document.documentElement.lang).toBe("en");
    expect(t("nav.settings")).toBe("Settings");

    const persisted = JSON.parse(
      localStorage.getItem("braid-appearance") ?? "{}",
    ) as { locale?: string };
    expect(persisted.locale).toBe("en");

    // Reloading settings preserves the persisted English locale in mock mode.
    await useSettingsStore.getState().load();
    expect(useSettingsStore.getState().settings.locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");

    await useSettingsStore.getState().setLocale("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(t("nav.settings")).toBe("设置");
  });

  test("date and relative time helpers adapt cleanly to zh-CN and en locales", () => {
    const now = new Date(2026, 11, 9, 15, 0).getTime();
    const yesterday = new Date(2026, 11, 8, 19, 50).getTime();

    expect(formatTurnDateTime(yesterday, now, "zh-CN")).toBe(
      "2026年12月8日 19:50",
    );
    expect(formatTurnDateTime(yesterday, now, "en")).toBe("Dec 8, 2026, 19:50");

    const turns = [
      {
        turnNumber: 1,
        rowIndex: 0,
        itemId: "u1",
        ts: yesterday,
        userText: "Hi",
        agentPreview: "",
      },
      {
        turnNumber: 2,
        rowIndex: 2,
        itemId: "u2",
        ts: now,
        userText: "Next",
        agentPreview: "",
      },
    ];
    expect(
      buildTurnTimelineGroups(turns, now, "zh-CN").map((g) => g.title),
    ).toEqual(["昨天", "今天"]);
    expect(
      buildTurnTimelineGroups(turns, now, "en").map((g) => g.title),
    ).toEqual(["Yesterday", "Today"]);

    expect(formatRelativeTime(now - 20_000, now, "zh-CN")).toBe("刚刚");
    expect(formatRelativeTime(now - 20_000, now, "en")).toBe("Just now");
    expect(formatElapsedCompact(now - 95_000, now, "zh-CN")).toBe("1分35秒");
    expect(formatElapsedCompact(now - 95_000, now, "en")).toBe("1m 35s");

    const dailySchedule: ScheduledTask = {
      id: "sched-1",
      title: "Check",
      prompt: "Check repo",
      workspaceId: null,
      provider: null,
      model: null,
      effort: null,
      approvalPolicy: "ask",
      repeatKind: "daily",
      timeOfDay: "09:00",
      daysOfWeek: [],
      intervalMinutes: null,
      runAt: null,
      timezoneOffsetMinutes: 480,
      enabled: true,
      notifyMode: "important",
      newChatEachRun: true,
      lastRunAt: null,
      lastRunStatus: null,
      lastTaskId: null,
      nextRunAt: null,
      createdAt: now,
      updatedAt: now,
    };
    expect(formatRepeatSummary(dailySchedule, "zh-CN")).toBe("每天 09:00");
    expect(formatRepeatSummary(dailySchedule, "en")).toBe("Daily at 09:00");
    expect(formatNextRunRelative(null, "zh-CN")).toBe("未排期");
    expect(formatNextRunRelative(null, "en")).toBe("Unscheduled");
  });

  test("SettingsNav and Shortcuts support bilingual search keywords in both locales", async () => {
    // In zh-CN mode, English keywords still match.
    await useSettingsStore.getState().setLocale("zh-CN");
    expect(
      filterSettingsCategories("language").some(
        (item) => item.category.id === "general",
      ),
    ).toBe(true);
    expect(
      filterSettingsCategories("proxy").some(
        (item) => item.category.id === "providers",
      ),
    ).toBe(true);

    // In en mode, Chinese keywords still match and matchedHint renders in English.
    await useSettingsStore.getState().setLocale("en");
    const zhQueryInEn = filterSettingsCategories("语言", "en");
    expect(zhQueryInEn[0]?.category.id).toBe("general");
    expect(zhQueryInEn[0]?.matchedHint).toBe("Interface Language");

    const enShortcuts = buildShortcutList([], {}, "en");
    expect(
      filterShortcuts(enShortcuts, "审批").some(
        (entry) => entry.id === "approval.quick",
      ),
    ).toBe(true);
    expect(
      filterShortcuts(enShortcuts, "palette").some(
        (entry) => entry.id === "shell.palette",
      ),
    ).toBe(true);
  });
});
