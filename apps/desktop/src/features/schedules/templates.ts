import type {
  ApprovalPolicy,
  ScheduledTask,
  ScheduleNotifyMode,
  ScheduleRepeatKind,
} from "@braid/protocol-ts";
import { getLocale, type Locale, type MessageKey, t } from "../../i18n";

export type ScheduleTemplateIcon =
  | "diff"
  | "test"
  | "shield"
  | "todo"
  | "branch"
  | "brief";

export interface ScheduleTemplate {
  id: string;
  icon: ScheduleTemplateIcon;
  title: string;
  description: string;
  scheduleBadge: string;
  prompt: string;
  repeatKind: ScheduleRepeatKind;
  timeOfDay: string;
  daysOfWeek?: number[];
  freeChat?: boolean;
}

function makeTemplate(spec: {
  id: string;
  icon: ScheduleTemplateIcon;
  titleKey: MessageKey;
  descKey: MessageKey;
  badgeKey: MessageKey;
  promptKey: MessageKey;
  repeatKind: ScheduleRepeatKind;
  timeOfDay: string;
  daysOfWeek?: number[];
  freeChat?: boolean;
}): ScheduleTemplate {
  return {
    id: spec.id,
    icon: spec.icon,
    get title() {
      return t(spec.titleKey);
    },
    get description() {
      return t(spec.descKey);
    },
    get scheduleBadge() {
      return t(spec.badgeKey);
    },
    get prompt() {
      return t(spec.promptKey);
    },
    repeatKind: spec.repeatKind,
    timeOfDay: spec.timeOfDay,
    daysOfWeek: spec.daysOfWeek,
    freeChat: spec.freeChat,
  };
}

export const scheduleTemplates: readonly ScheduleTemplate[] = [
  makeTemplate({
    id: "daily-code-summary",
    icon: "diff",
    titleKey: "schedules.template.dailySummary.title",
    descKey: "schedules.template.dailySummary.desc",
    badgeKey: "schedules.template.dailySummary.badge",
    promptKey: "schedules.template.dailySummary.prompt",
    repeatKind: "daily",
    timeOfDay: "18:30",
  }),
  makeTemplate({
    id: "weekday-regression-check",
    icon: "test",
    titleKey: "schedules.template.regression.title",
    descKey: "schedules.template.regression.desc",
    badgeKey: "schedules.template.regression.badge",
    promptKey: "schedules.template.regression.prompt",
    repeatKind: "weekdays",
    timeOfDay: "09:00",
  }),
  makeTemplate({
    id: "weekly-security-audit",
    icon: "shield",
    titleKey: "schedules.template.security.title",
    descKey: "schedules.template.security.desc",
    badgeKey: "schedules.template.security.badge",
    promptKey: "schedules.template.security.prompt",
    repeatKind: "weekly",
    timeOfDay: "10:00",
    daysOfWeek: [1],
  }),
  makeTemplate({
    id: "weekly-todo-cleanup",
    icon: "todo",
    titleKey: "schedules.template.todo.title",
    descKey: "schedules.template.todo.desc",
    badgeKey: "schedules.template.todo.badge",
    promptKey: "schedules.template.todo.prompt",
    repeatKind: "weekly",
    timeOfDay: "17:00",
    daysOfWeek: [5],
  }),
  makeTemplate({
    id: "weekly-branch-report",
    icon: "branch",
    titleKey: "schedules.template.branchReport.title",
    descKey: "schedules.template.branchReport.desc",
    badgeKey: "schedules.template.branchReport.badge",
    promptKey: "schedules.template.branchReport.prompt",
    repeatKind: "weekly",
    timeOfDay: "18:00",
    daysOfWeek: [5],
  }),
  makeTemplate({
    id: "daily-free-briefing",
    icon: "brief",
    titleKey: "schedules.template.freeBriefing.title",
    descKey: "schedules.template.freeBriefing.desc",
    badgeKey: "schedules.template.freeBriefing.badge",
    promptKey: "schedules.template.freeBriefing.prompt",
    repeatKind: "daily",
    timeOfDay: "09:00",
    freeChat: true,
  }),
];

export const repeatKindLabels: Record<ScheduleRepeatKind, string> = {
  get daily() {
    return t("schedules.repeat.daily");
  },
  get weekdays() {
    return t("schedules.repeat.weekdays");
  },
  get weekly() {
    return t("schedules.repeat.weekly");
  },
  get hourly() {
    return t("schedules.repeat.hourly");
  },
  get intervalMinutes() {
    return t("schedules.repeat.intervalMinutes");
  },
  get once() {
    return t("schedules.repeat.once");
  },
};

export const repeatKindOptions: readonly {
  value: ScheduleRepeatKind;
  label: string;
}[] = (
  ["daily", "weekdays", "weekly", "hourly", "intervalMinutes", "once"] as const
).map((value) => ({
  value,
  get label() {
    return repeatKindLabels[value];
  },
}));

export const notifyModeLabels: Record<ScheduleNotifyMode, string> = {
  get important() {
    return t("schedules.notify.important");
  },
  get all() {
    return t("schedules.notify.all");
  },
  get silent() {
    return t("schedules.notify.silent");
  },
};

export const notifyModeOptions: readonly {
  value: ScheduleNotifyMode;
  label: string;
}[] = (["important", "all", "silent"] as const).map((value) => ({
  value,
  get label() {
    return notifyModeLabels[value];
  },
}));

export const scheduleApprovalLabels: Record<ApprovalPolicy, string> = {
  get ask() {
    return t("approval.policy.ask");
  },
  get autoEdit() {
    return t("approval.policy.autoEdit");
  },
  get fullAuto() {
    return t("approval.policy.fullAuto");
  },
};

export const scheduleApprovalOptions: readonly {
  value: ApprovalPolicy;
  label: string;
}[] = (["ask", "autoEdit", "fullAuto"] as const).map((value) => ({
  value,
  get label() {
    return scheduleApprovalLabels[value];
  },
}));

const weekdayKeys: readonly {
  value: number;
  shortKey: MessageKey;
  labelKey: MessageKey;
}[] = [
  {
    value: 1,
    shortKey: "schedules.weekday.1.short",
    labelKey: "schedules.weekday.1.label",
  },
  {
    value: 2,
    shortKey: "schedules.weekday.2.short",
    labelKey: "schedules.weekday.2.label",
  },
  {
    value: 3,
    shortKey: "schedules.weekday.3.short",
    labelKey: "schedules.weekday.3.label",
  },
  {
    value: 4,
    shortKey: "schedules.weekday.4.short",
    labelKey: "schedules.weekday.4.label",
  },
  {
    value: 5,
    shortKey: "schedules.weekday.5.short",
    labelKey: "schedules.weekday.5.label",
  },
  {
    value: 6,
    shortKey: "schedules.weekday.6.short",
    labelKey: "schedules.weekday.6.label",
  },
  {
    value: 7,
    shortKey: "schedules.weekday.7.short",
    labelKey: "schedules.weekday.7.label",
  },
];

export const weekdayOptions: readonly {
  value: number;
  short: string;
  label: string;
}[] = weekdayKeys.map(({ value, shortKey, labelKey }) => ({
  value,
  get short() {
    return t(shortKey);
  },
  get label() {
    return t(labelKey);
  },
}));

export function formatTimezoneLabel(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  return mins === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${String(mins).padStart(2, "0")}`;
}

export function formatRepeatSummary(
  schedule: ScheduledTask,
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  switch (schedule.repeatKind) {
    case "daily":
      return t(
        "schedules.repeat.summaryDaily",
        { time: schedule.timeOfDay },
        locale,
      );
    case "weekdays":
      return t(
        "schedules.repeat.summaryWeekdays",
        { time: schedule.timeOfDay },
        locale,
      );
    case "weekly": {
      const names = schedule.daysOfWeek
        .map((day) => {
          const entry = weekdayKeys.find((item) => item.value === day);
          return entry ? t(entry.labelKey, undefined, locale) : undefined;
        })
        .filter(Boolean);
      const separator = locale === "zh-CN" ? "\u3001" : ", ";
      const dayPart =
        names.length > 0
          ? names.join(separator)
          : t("schedules.repeat.weekly", undefined, locale);
      return `${dayPart} ${schedule.timeOfDay}`;
    }
    case "hourly": {
      const minute = schedule.timeOfDay.split(":")[1] ?? "00";
      return t("schedules.repeat.summaryHourly", { minute }, locale);
    }
    case "intervalMinutes":
      return t(
        "schedules.repeat.summaryInterval",
        { minutes: Math.max(5, schedule.intervalMinutes ?? 60) },
        locale,
      );
    case "once":
      return schedule.runAt
        ? t(
            "schedules.repeat.summaryOnceAt",
            { time: formatTimestamp(schedule.runAt, locale) },
            locale,
          )
        : t("schedules.repeat.once", undefined, locale);
  }
}

export function formatTimestamp(ts: number, localeOverride?: Locale): string {
  const locale = localeOverride ?? getLocale();
  const date = new Date(ts);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const now = new Date();
  if (locale === "en") {
    const datePart = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      ...(year === now.getFullYear() ? {} : { year: "numeric" }),
    }).format(date);
    return `${datePart}, ${hour}:${minute}`;
  }
  if (year === now.getFullYear()) {
    return `${month}-${day} ${hour}:${minute}`;
  }
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

export function formatNextRunRelative(
  ts: number | null,
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? getLocale();
  if (ts === null) return t("schedules.unscheduled", undefined, locale);
  const now = new Date();
  const target = new Date(ts);
  const hhmm = `${String(target.getHours()).padStart(2, "0")}:${String(target.getMinutes()).padStart(2, "0")}`;
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();
  const diffDays = Math.round((startOfTarget - startOfToday) / 86_400_000);
  if (diffDays === 0) return `${t("time.today", undefined, locale)} ${hhmm}`;
  if (diffDays === 1) return `${t("time.tomorrow", undefined, locale)} ${hhmm}`;
  if (diffDays === 2)
    return `${t("time.dayAfterTomorrow", undefined, locale)} ${hhmm}`;
  return formatTimestamp(ts, locale);
}

export function toDatetimeLocalValue(ts: number): string {
  const date = new Date(ts);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

export function formatDurationMs(
  startedAt: number,
  finishedAt: number | null,
  localeOverride?: Locale,
): string {
  if (finishedAt === null)
    return t("schedules.durationRunning", undefined, localeOverride);
  const diff = Math.max(0, finishedAt - startedAt);
  if (diff < 1000) return `${diff}ms`;
  const secs = Math.round(diff / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}
