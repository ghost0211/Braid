import type { ConversationDensity, ToolKind } from "@braid/protocol-ts";
import type {
  TranscriptItem,
  TranscriptToolItem,
} from "../../stores/transcript";

export type ConversationRowKind = "item" | "toolGroup" | "activityGroup";

export interface ConversationRow {
  key: string;
  kind: ConversationRowKind;
  items: TranscriptItem[];
  grouped: boolean;
}

export interface ActivityGroupSummary {
  active: boolean;
  failedCount: number;
  text: string;
}

/** Presentation details for agent tools that schedule work or manage background tasks. */
export function taskTool(item: TranscriptToolItem) {
  const input = item.input as Record<string, unknown> | null;
  const name = item.title.trim().toLowerCase();
  if (
    /^(?:run )?schedule$/.test(name) ||
    input?.DurationSeconds !== undefined ||
    input?.CronExpression !== undefined
  ) {
    const seconds = Number(input?.DurationSeconds);
    return {
      kind: "schedule" as const,
      seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
      cron:
        typeof input?.CronExpression === "string" ? input.CronExpression : "",
      prompt:
        typeof input?.Prompt === "string"
          ? compactSnippet(input.Prompt, 44)
          : "",
    };
  }
  if (/^(?:run )?manage[ _]task$/.test(name)) {
    const action = String(input?.Action ?? "").toLowerCase();
    const label =
      action === "status"
        ? "查看后台任务状态"
        : action === "kill"
          ? "终止后台任务"
          : action === "list"
            ? "列出后台任务"
            : "管理后台任务";
    return { kind: "manage" as const, label };
  }
  return null;
}

/** Normalizes a path or file URI against a task workspace cwd. */
export function relativeWorkspacePath(cwd: string, path: string): string {
  let cleanPath = path.trim();
  if (cleanPath.toLowerCase().startsWith("file:")) {
    try {
      cleanPath = decodeURIComponent(new URL(cleanPath).pathname);
    } catch {
      cleanPath = cleanPath.replace(/^file:\/\//i, "");
    }
  }
  cleanPath = cleanPath
    .replace(/[#?].*$/, "")
    .replace(/\\/g, "/")
    .replace(/^\/([A-Za-z]:\/)/, "$1");
  const cleanCwd = cwd
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/([A-Za-z]:\/)/, "$1")
    .replace(/\/+$/, "");
  if (!cleanCwd) return cleanPath;
  const isWindows =
    /^[A-Za-z]:\//.test(cleanCwd) || /^[A-Za-z]:\//.test(cleanPath);
  const lhs = isWindows ? cleanPath.toLowerCase() : cleanPath;
  const rhs = isWindows ? cleanCwd.toLowerCase() : cleanCwd;
  if (lhs === rhs) return ".";
  if (lhs.startsWith(`${rhs}/`)) return cleanPath.slice(cleanCwd.length + 1);
  return cleanPath;
}

function isGroupableReadSearchTool(
  item: TranscriptItem,
): item is TranscriptToolItem {
  return (
    item.kind === "tool" &&
    (item.toolKind === "read" || item.toolKind === "search") &&
    item.status === "completed"
  );
}

/**
 * Returns true when an item represents an intermediate agent step that should
 * be folded into an activity summary group under `compact` density.
 * Pending approval cards, error cards, notices, turn separators, user prompts,
 * and agent replies are never folded.
 */
export function isCollapsibleActivityItem(item: TranscriptItem): boolean {
  switch (item.kind) {
    case "reasoning":
    case "file":
    case "plan":
      return true;
    case "tool":
      return taskTool(item) === null;
    case "permission":
      return item.resolution !== null;
    case "user":
    case "agent":
    case "error":
    case "notice":
    case "turnSeparator":
      return false;
  }
}

/**
 * Transforms flat transcript items into virtualized rows according to the
 * configured conversation information density.
 */
export function buildConversationRows(
  items: readonly TranscriptItem[],
  density: ConversationDensity = "compact",
): ConversationRow[] {
  if (density === "detailed") {
    return items.map((item) => ({
      key: item.id,
      kind: "item",
      items: [item],
      grouped: false,
    }));
  }

  const rows: ConversationRow[] = [];
  let index = 0;

  if (density === "compact") {
    while (index < items.length) {
      const current = items[index];
      if (isCollapsibleActivityItem(current)) {
        let end = index + 1;
        while (end < items.length && isCollapsibleActivityItem(items[end])) {
          end += 1;
        }
        rows.push({
          key: `activity:${current.id}`,
          kind: "activityGroup",
          items: items.slice(index, end),
          grouped: true,
        });
        index = end;
        continue;
      }
      rows.push({
        key: current.id,
        kind: "item",
        items: [current],
        grouped: false,
      });
      index += 1;
    }
    return rows;
  }

  // `balanced`: show each step as a single line, while still grouping runs of
  // three or more consecutive completed read/search tools of the same kind.
  while (index < items.length) {
    const current = items[index];
    if (isGroupableReadSearchTool(current)) {
      let end = index + 1;
      while (true) {
        const candidate = items[end];
        if (
          !candidate ||
          !isGroupableReadSearchTool(candidate) ||
          candidate.toolKind !== current.toolKind
        ) {
          break;
        }
        end += 1;
      }
      if (end - index >= 3) {
        rows.push({
          key: `group:${current.id}`,
          kind: "toolGroup",
          items: items.slice(index, end),
          grouped: true,
        });
        index = end;
        continue;
      }
    }
    rows.push({
      key: current.id,
      kind: "item",
      items: [current],
      grouped: false,
    });
    index += 1;
  }
  return rows;
}

function compactSnippet(text: string, maxLen = 56): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function formatShortDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.floor(durationMs / 60_000)}m ${Math.round(
    (durationMs % 60_000) / 1000,
  )}s`;
}

function extractToolPath(item: TranscriptToolItem): string | null {
  if (item.toolKind === "execute") return null;
  const location = item.locations[0];
  if (location) return location.path;
  const title = item.title
    .replace(/^File\s+/i, "")
    .replace(/^Search\s+.+?\s+in\s+/i, "");
  return /[/\\]/.test(title) ? title : null;
}

function extractToolTarget(item: TranscriptToolItem, cwd: string): string {
  if (item.toolKind === "execute") {
    if (
      item.input &&
      typeof item.input === "object" &&
      "CommandLine" in item.input &&
      typeof item.input.CommandLine === "string"
    ) {
      return item.input.CommandLine;
    }
    return item.title;
  }
  const path = extractToolPath(item);
  if (path) return cwd ? relativeWorkspacePath(cwd, path) : path;
  return item.title;
}

function activeToolVerb(kind: ToolKind): string {
  switch (kind) {
    case "execute":
      return "运行";
    case "read":
      return "读取";
    case "search":
      return "搜索";
    case "edit":
      return "编辑";
    case "delete":
      return "删除";
    case "move":
      return "移动";
    case "fetch":
      return "获取";
    case "mcp":
      return "调用 MCP";
    case "think":
      return "思考";
    case "other":
      return "执行";
  }
}

function singleToolPrefix(kind: ToolKind): string {
  switch (kind) {
    case "execute":
      return "执行命令";
    case "read":
      return "读取文件";
    case "search":
      return "搜索";
    case "edit":
      return "修改文件";
    case "delete":
      return "删除文件";
    case "move":
      return "移动文件";
    case "fetch":
      return "获取资源";
    case "mcp":
      return "MCP";
    case "think":
      return "思考过程";
    case "other":
      return "调用工具";
  }
}

/**
 * Generates an informative single-line summary for a collapsed `activityGroup`,
 * distinguishing active in-progress runs from completed step batches.
 */
export function summarizeActivityGroup(
  items: readonly TranscriptItem[],
  cwd = "",
): ActivityGroupSummary {
  let failedCount = 0;
  let activeItem: TranscriptItem | null = null;

  for (const item of items) {
    if (item.kind === "tool" && item.status === "failed") {
      failedCount += 1;
    }
    if (
      (item.kind === "reasoning" && item.streaming) ||
      (item.kind === "tool" &&
        (item.status === "inProgress" || item.status === "pending"))
    ) {
      activeItem = item;
    }
  }

  if (activeItem) {
    if (activeItem.kind === "reasoning") {
      return {
        active: true,
        failedCount,
        text:
          items.length === 1 ? "思考中…" : `思考中…（共 ${items.length} 步）`,
      };
    }
    if (activeItem.kind === "tool") {
      const verb = activeToolVerb(activeItem.toolKind);
      const target = compactSnippet(extractToolTarget(activeItem, cwd), 52);
      return {
        active: true,
        failedCount,
        text:
          items.length === 1
            ? `正在${verb} · ${target}`
            : `正在执行（共 ${items.length} 步）· ${verb} ${target}`,
      };
    }
  }

  if (items.length === 1) {
    const item = items[0];
    switch (item.kind) {
      case "reasoning": {
        const suffix =
          item.durationMs === null
            ? ""
            : ` ${formatShortDuration(item.durationMs)}`;
        return { active: false, failedCount, text: `已思考${suffix}` };
      }
      case "tool": {
        const prefix = singleToolPrefix(item.toolKind);
        const failTag = item.status === "failed" ? "（失败）" : "";
        const target = compactSnippet(extractToolTarget(item, cwd), 56);
        return {
          active: false,
          failedCount,
          text: `${prefix}${failTag} · ${target}`,
        };
      }
      case "file": {
        const prefix =
          item.change === "added"
            ? "新增文件"
            : item.change === "deleted"
              ? "删除文件"
              : item.change === "modified"
                ? "修改文件"
                : "重命名文件";
        const path = compactSnippet(
          cwd ? relativeWorkspacePath(cwd, item.path) : item.path,
          56,
        );
        return { active: false, failedCount, text: `${prefix} · ${path}` };
      }
      case "plan": {
        const done = item.entries.filter(
          (e) => e.status === "completed",
        ).length;
        return {
          active: false,
          failedCount,
          text: `执行计划 · 已完成 ${done}/${item.entries.length} 项`,
        };
      }
      case "permission": {
        const prefix = item.resolution?.byPolicy
          ? "策略自动审批"
          : "审批已处理";
        return {
          active: false,
          failedCount,
          text: `${prefix} · ${compactSnippet(item.title, 48)}`,
        };
      }
      default:
        return { active: false, failedCount, text: "已执行 1 步" };
    }
  }

  const counts = {
    reasoning: 0,
    read: 0,
    search: 0,
    edit: 0,
    execute: 0,
    plan: 0,
    fetch: 0,
    mcp: 0,
    other: 0,
    permission: 0,
    policyAutoPermission: 0,
  };

  for (const item of items) {
    switch (item.kind) {
      case "reasoning":
        counts.reasoning += 1;
        break;
      case "file":
        counts.edit += 1;
        break;
      case "plan":
        counts.plan += 1;
        break;
      case "permission":
        counts.permission += 1;
        if (item.resolution?.byPolicy) counts.policyAutoPermission += 1;
        break;
      case "tool":
        switch (item.toolKind) {
          case "read":
            counts.read += 1;
            break;
          case "search":
            counts.search += 1;
            break;
          case "edit":
          case "delete":
          case "move":
            counts.edit += 1;
            break;
          case "execute":
            counts.execute += 1;
            break;
          case "fetch":
            counts.fetch += 1;
            break;
          case "think":
            counts.reasoning += 1;
            break;
          case "mcp":
            counts.mcp += 1;
            break;
          case "other":
            counts.other += 1;
            break;
        }
        break;
      default:
        break;
    }
  }

  const parts: string[] = [];
  if (counts.reasoning > 0) parts.push(`思考 ${counts.reasoning}`);
  if (counts.read > 0) parts.push(`读取 ${counts.read}`);
  if (counts.search > 0) parts.push(`搜索 ${counts.search}`);
  if (counts.edit > 0) parts.push(`编辑 ${counts.edit}`);
  if (counts.execute > 0) parts.push(`命令 ${counts.execute}`);
  if (counts.plan > 0) parts.push(`计划 ${counts.plan}`);
  if (counts.fetch > 0) parts.push(`获取 ${counts.fetch}`);
  if (counts.mcp > 0) parts.push(`MCP ${counts.mcp}`);
  if (counts.other > 0) parts.push(`工具 ${counts.other}`);
  if (counts.permission > 0) {
    if (counts.policyAutoPermission === counts.permission) {
      parts.push(`策略自动审批 ${counts.permission}`);
    } else if (counts.policyAutoPermission > 0) {
      parts.push(
        `审批 ${counts.permission}（含策略自动 ${counts.policyAutoPermission}）`,
      );
    } else {
      parts.push(`审批 ${counts.permission}`);
    }
  }
  if (failedCount > 0) parts.push(`失败 ${failedCount}`);

  const detail = parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
  return {
    active: false,
    failedCount,
    text: `已执行 ${items.length} 步${detail}`,
  };
}
