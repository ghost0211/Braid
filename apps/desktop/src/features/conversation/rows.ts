import type { ConversationDensity, ToolKind } from "@braid/protocol-ts";
import { t } from "../../i18n";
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
        ? t("conversation.rows.manageStatus")
        : action === "kill"
          ? t("conversation.rows.manageKill")
          : action === "list"
            ? t("conversation.rows.manageList")
            : t("conversation.rows.manageOther");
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
      return t("conversation.rows.verb.execute");
    case "read":
      return t("conversation.rows.verb.read");
    case "search":
      return t("conversation.rows.verb.search");
    case "edit":
      return t("conversation.rows.verb.edit");
    case "delete":
      return t("conversation.rows.verb.delete");
    case "move":
      return t("conversation.rows.verb.move");
    case "fetch":
      return t("conversation.rows.verb.fetch");
    case "mcp":
      return t("conversation.rows.verb.mcp");
    case "think":
      return t("conversation.rows.verb.think");
    case "other":
      return t("conversation.rows.verb.other");
  }
}

function singleToolPrefix(kind: ToolKind): string {
  switch (kind) {
    case "execute":
      return t("conversation.rows.single.execute");
    case "read":
      return t("conversation.rows.single.read");
    case "search":
      return t("conversation.rows.single.search");
    case "edit":
      return t("conversation.rows.single.edit");
    case "delete":
      return t("conversation.rows.single.delete");
    case "move":
      return t("conversation.rows.single.move");
    case "fetch":
      return t("conversation.rows.single.fetch");
    case "mcp":
      return t("conversation.rows.single.mcp");
    case "think":
      return t("conversation.rows.single.think");
    case "other":
      return t("conversation.rows.single.other");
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
          items.length === 1
            ? t("conversation.view.thinking")
            : t("conversation.rows.thinkingMulti", { count: items.length }),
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
            ? t("conversation.rows.runningSingle", { verb, target })
            : t("conversation.rows.runningMulti", {
                count: items.length,
                verb,
                target,
              }),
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
        return {
          active: false,
          failedCount,
          text: t("conversation.rows.thoughtSingle", { suffix }),
        };
      }
      case "tool": {
        const prefix = singleToolPrefix(item.toolKind);
        const failTag =
          item.status === "failed" ? t("conversation.rows.failedTag") : "";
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
            ? t("conversation.rows.fileAdded")
            : item.change === "deleted"
              ? t("conversation.rows.fileDeleted")
              : item.change === "modified"
                ? t("conversation.rows.fileModified")
                : t("conversation.rows.fileRenamed");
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
          text: t("conversation.rows.planProgress", {
            done,
            total: item.entries.length,
          }),
        };
      }
      case "permission": {
        const prefix = item.resolution?.byPolicy
          ? t("conversation.rows.policyAuto")
          : t("conversation.view.approvalHandled");
        return {
          active: false,
          failedCount,
          text: `${prefix} · ${compactSnippet(item.title, 48)}`,
        };
      }
      default:
        return {
          active: false,
          failedCount,
          text: t("conversation.rows.stepOne"),
        };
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
  if (counts.reasoning > 0)
    parts.push(
      t("conversation.rows.count.reasoning", { count: counts.reasoning }),
    );
  if (counts.read > 0)
    parts.push(t("conversation.rows.count.read", { count: counts.read }));
  if (counts.search > 0)
    parts.push(t("conversation.rows.count.search", { count: counts.search }));
  if (counts.edit > 0)
    parts.push(t("conversation.rows.count.edit", { count: counts.edit }));
  if (counts.execute > 0)
    parts.push(t("conversation.rows.count.execute", { count: counts.execute }));
  if (counts.plan > 0)
    parts.push(t("conversation.rows.count.plan", { count: counts.plan }));
  if (counts.fetch > 0)
    parts.push(t("conversation.rows.count.fetch", { count: counts.fetch }));
  if (counts.mcp > 0)
    parts.push(t("conversation.rows.count.mcp", { count: counts.mcp }));
  if (counts.other > 0)
    parts.push(t("conversation.rows.count.other", { count: counts.other }));
  if (counts.permission > 0) {
    if (counts.policyAutoPermission === counts.permission) {
      parts.push(
        t("conversation.rows.count.policyAuto", { count: counts.permission }),
      );
    } else if (counts.policyAutoPermission > 0) {
      parts.push(
        t("conversation.rows.count.permissionMixed", {
          total: counts.permission,
          auto: counts.policyAutoPermission,
        }),
      );
    } else {
      parts.push(
        t("conversation.rows.count.permission", { count: counts.permission }),
      );
    }
  }
  if (failedCount > 0)
    parts.push(t("conversation.rows.count.failed", { count: failedCount }));

  const detail = parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
  return {
    active: false,
    failedCount,
    text: t("conversation.rows.stepsTotal", { count: items.length, detail }),
  };
}
