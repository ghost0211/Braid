import type {
  ApprovalPolicy,
  ScheduledTask,
  ScheduleNotifyMode,
  ScheduleRepeatKind,
} from "@braid/protocol-ts";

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

export const scheduleTemplates: readonly ScheduleTemplate[] = [
  {
    id: "daily-code-summary",
    icon: "diff",
    title: "每日代码变更汇总",
    description: "总结当天仓库内已提交与工作区改动，梳理风险点与待补测试。",
    scheduleBadge: "每天 18:30",
    prompt:
      "梳理今天仓库内所有提交与工作区改动，总结核心变更点、潜在回归风险与未覆盖的测试项，按模块输出一份简洁的每日工程简报。",
    repeatKind: "daily",
    timeOfDay: "18:30",
  },
  {
    id: "weekday-regression-check",
    icon: "test",
    title: "定时回归测试巡检",
    description: "每个工作日定时运行测试套件，定位失败用例并给出排查建议。",
    scheduleBadge: "工作日 09:00",
    prompt:
      "运行项目核心单元测试与类型检查，汇总通过情况；若发现失败用例或新增警告，分析根因并给出最小修复建议。",
    repeatKind: "weekdays",
    timeOfDay: "09:00",
  },
  {
    id: "weekly-security-audit",
    icon: "shield",
    title: "依赖与安全检查",
    description: "定期扫描过期依赖与已知安全漏洞，评估升级影响与优先级。",
    scheduleBadge: "每周一 10:00",
    prompt:
      "检查项目依赖清单中的过期版本与潜在安全漏洞，按高/中/低优先级列出需要升级的依赖包、破坏性变更说明和推荐升级顺序。",
    repeatKind: "weekly",
    timeOfDay: "10:00",
    daysOfWeek: [1],
  },
  {
    id: "weekly-todo-cleanup",
    icon: "todo",
    title: "待办与 TODO 整理",
    description: "梳理代码库中新增 TODO/FIXME 与未闭环文档，按模块归类跟进。",
    scheduleBadge: "每周五 17:00",
    prompt:
      "扫描仓库中的 TODO、FIXME 与最近修改的设计文档，整理尚未闭环的事项并按优先级和文件位置输出清单。",
    repeatKind: "weekly",
    timeOfDay: "17:00",
    daysOfWeek: [5],
  },
  {
    id: "weekly-branch-report",
    icon: "branch",
    title: "PR / 分支状态周报",
    description: "盘点活跃开发分支、未合并提交与本周交付进展，生成周报草稿。",
    scheduleBadge: "每周五 18:00",
    prompt:
      "查看当前 Git 分支、最近一周的提交记录与未合并改动，整理成一份面向团队同步的周报草稿，包含已完成事项、进行中分支和阻塞点。",
    repeatKind: "weekly",
    timeOfDay: "18:00",
    daysOfWeek: [5],
  },
  {
    id: "daily-free-briefing",
    icon: "brief",
    title: "每日资讯 / 自由助手定时简报",
    description: "在自由会话中按日程整理今日待办思路、复盘要点与行动清单。",
    scheduleBadge: "每天 09:00",
    prompt:
      "以自由助手身份生成今天的晨间工作简报框架：列出高优先级目标建议、时间块分配提示以及今日需要重点关注的风险检查项。",
    repeatKind: "daily",
    timeOfDay: "09:00",
    freeChat: true,
  },
];

export const repeatKindLabels: Record<ScheduleRepeatKind, string> = {
  daily: "每天",
  weekdays: "工作日",
  weekly: "每周",
  hourly: "每小时",
  intervalMinutes: "自定义间隔",
  once: "仅一次",
};

export const repeatKindOptions: readonly {
  value: ScheduleRepeatKind;
  label: string;
}[] = [
  { value: "daily", label: "每天" },
  { value: "weekdays", label: "工作日" },
  { value: "weekly", label: "每周" },
  { value: "hourly", label: "每小时" },
  { value: "intervalMinutes", label: "自定义间隔" },
  { value: "once", label: "仅一次" },
];

export const notifyModeLabels: Record<ScheduleNotifyMode, string> = {
  important: "重要更新或失败",
  all: "全部结果",
  silent: "静音",
};

export const notifyModeOptions: readonly {
  value: ScheduleNotifyMode;
  label: string;
}[] = [
  { value: "important", label: "重要更新或失败" },
  { value: "all", label: "全部结果" },
  { value: "silent", label: "静音" },
];

export const scheduleApprovalLabels: Record<ApprovalPolicy, string> = {
  ask: "每次询问",
  autoEdit: "自动接受编辑",
  fullAuto: "全自动",
};

export const scheduleApprovalOptions: readonly {
  value: ApprovalPolicy;
  label: string;
}[] = [
  { value: "ask", label: "每次询问" },
  { value: "autoEdit", label: "自动接受编辑" },
  { value: "fullAuto", label: "全自动" },
];

export const weekdayOptions: readonly {
  value: number;
  short: string;
  label: string;
}[] = [
  { value: 1, short: "一", label: "周一" },
  { value: 2, short: "二", label: "周二" },
  { value: 3, short: "三", label: "周三" },
  { value: 4, short: "四", label: "周四" },
  { value: 5, short: "五", label: "周五" },
  { value: 6, short: "六", label: "周六" },
  { value: 7, short: "日", label: "周日" },
];

export function formatTimezoneLabel(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const mins = abs % 60;
  return mins === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${String(mins).padStart(2, "0")}`;
}

export function formatRepeatSummary(schedule: ScheduledTask): string {
  switch (schedule.repeatKind) {
    case "daily":
      return `每天 ${schedule.timeOfDay}`;
    case "weekdays":
      return `工作日 ${schedule.timeOfDay}`;
    case "weekly": {
      const names = schedule.daysOfWeek
        .map((day) => weekdayOptions.find((item) => item.value === day)?.label)
        .filter(Boolean);
      const dayPart = names.length > 0 ? names.join("、") : "每周";
      return `${dayPart} ${schedule.timeOfDay}`;
    }
    case "hourly": {
      const minute = schedule.timeOfDay.split(":")[1] ?? "00";
      return `每小时 :${minute}`;
    }
    case "intervalMinutes":
      return `每 ${Math.max(5, schedule.intervalMinutes ?? 60)} 分钟`;
    case "once":
      return schedule.runAt
        ? `仅一次 · ${formatTimestamp(schedule.runAt)}`
        : "仅一次";
  }
}

export function formatTimestamp(ts: number): string {
  const date = new Date(ts);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const now = new Date();
  if (year === now.getFullYear()) {
    return `${month}-${day} ${hour}:${minute}`;
  }
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

export function formatNextRunRelative(ts: number | null): string {
  if (ts === null) return "未排期";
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
  if (diffDays === 0) return `今天 ${hhmm}`;
  if (diffDays === 1) return `明天 ${hhmm}`;
  if (diffDays === 2) return `后天 ${hhmm}`;
  return formatTimestamp(ts);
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
): string {
  if (finishedAt === null) return "执行中…";
  const diff = Math.max(0, finishedAt - startedAt);
  if (diff < 1000) return `${diff}ms`;
  const secs = Math.round(diff / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}
