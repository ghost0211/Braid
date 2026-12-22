import type {
  ConversationDensity,
  FileLocation,
  ToolKind,
  ToolOutput,
  ToolStatus,
} from "@braid/protocol-ts";
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleX,
  Clock3,
  FileDiff,
  FileSymlink,
  FileText,
  Globe2,
  LoaderCircle,
  type LucideIcon,
  MessageSquare,
  Plug,
  Search,
  SquareTerminal,
  Trash2,
  Wrench,
} from "lucide-react";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { Markdown } from "../../components/markdown/LazyMarkdown";
import { t, useT } from "../../i18n";
import type { TranscriptToolItem } from "../../stores/transcript";
import { useFindTextHighlight } from "./find";
import { relativeWorkspacePath } from "./rows";

const CHILD_TOOL_ICONS: Record<ToolKind, LucideIcon> = {
  read: FileText,
  edit: FileDiff,
  delete: Trash2,
  move: FileSymlink,
  search: Search,
  execute: SquareTerminal,
  fetch: Globe2,
  think: MessageSquare,
  mcp: Plug,
  subagent: Bot,
  other: Wrench,
};

function childToolLabel(kind: ToolKind, status?: ToolStatus): string {
  switch (kind) {
    case "read":
      return status === "completed"
        ? t("conversation.view.tool.readDone")
        : t("conversation.view.tool.read");
    case "edit":
      return status === "completed"
        ? t("conversation.view.tool.editDone")
        : t("conversation.view.tool.edit");
    case "delete":
      return status === "completed"
        ? t("conversation.view.tool.deleteDone")
        : t("conversation.view.tool.delete");
    case "move":
      return status === "completed"
        ? t("conversation.view.tool.moveDone")
        : t("conversation.view.tool.move");
    case "search":
      return status === "completed"
        ? t("conversation.view.tool.searchDone")
        : t("conversation.view.tool.search");
    case "execute":
      return status === "completed"
        ? t("conversation.view.tool.executeDone")
        : t("conversation.view.tool.execute");
    case "fetch":
      return status === "completed"
        ? t("conversation.view.tool.fetchDone")
        : t("conversation.view.tool.fetch");
    case "think":
      return t("conversation.view.tool.think");
    case "mcp":
      return t("conversation.view.tool.mcp");
    case "subagent":
      return t("conversation.view.tool.subagent");
    case "other":
      return t("conversation.view.tool.other");
  }
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const sec = String(total % 60).padStart(2, "0");
  const min = String(Math.floor(total / 60) % 60).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  return hours ? `${hours}:${min}:${sec}` : `${min}:${sec}`;
}

function SubagentElapsed({ startedAt }: { startedAt: number }) {
  const tr = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span
      className="conversation-subagent-timer"
      title={tr("conversation.view.elapsedTime")}
    >
      {formatClock((now - startedAt) / 1000)}
    </span>
  );
}

function HighlightedText({
  itemId,
  field,
  text,
}: {
  itemId: string;
  field: string;
  text: string;
}) {
  const highlight = useFindTextHighlight(itemId, field, text, 0);
  if (!highlight) return <>{text}</>;
  let cursor = 0;
  return (
    <>
      {highlight.segments.map((segment) => {
        const start = cursor;
        cursor += segment.text.length;
        return segment.match ? (
          <mark
            key={`hit:${start}`}
            className="conversation-find-mark"
            data-active={segment.active || undefined}
          >
            {segment.text}
          </mark>
        ) : (
          segment.text
        );
      })}
    </>
  );
}

function StatusGlyph({ status }: { status: ToolStatus }) {
  const tr = useT();
  if (status === "inProgress" || status === "pending") {
    return (
      <LoaderCircle
        size={13}
        className="spin"
        role="img"
        aria-label={tr(
          status === "inProgress"
            ? "conversation.view.toolStatus.inProgress"
            : "conversation.view.toolStatus.pending",
        )}
      />
    );
  }
  if (status === "completed") {
    return (
      <CheckCircle2
        size={13}
        role="img"
        aria-label={tr("conversation.view.toolStatus.completed")}
      />
    );
  }
  return (
    <CircleX
      size={13}
      role="img"
      aria-label={tr("conversation.view.toolStatus.failed")}
    />
  );
}

export interface SubagentMeta {
  role: string | null;
  model: string | null;
  effort: string | null;
  prompt: string | null;
  background: boolean;
}

function firstString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

/** Extracts display metadata (role, model, reasoning effort, prompt) from cross-provider tool inputs. */
export function extractSubagentMeta(input: unknown): SubagentMeta {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      role: null,
      model: null,
      effort: null,
      prompt: typeof input === "string" && input.trim() ? input.trim() : null,
      background: false,
    };
  }
  const obj = input as Record<string, unknown>;
  let role = firstString(obj, [
    "Role",
    "role",
    "subagent_type",
    "subagent_name",
    "TypeName",
    "agentType",
    "agent",
  ]);
  if (!role) {
    const agentPath = firstString(obj, ["agentPath"]);
    if (agentPath) {
      const leaf = agentPath
        .replace(/\/+$/, "")
        .split("/")
        .filter(Boolean)
        .at(-1);
      if (leaf) role = leaf;
    }
  }
  const model = firstString(obj, ["model", "Model"]);
  const effort = firstString(obj, [
    "reasoningEffort",
    "reasoning_effort",
    "effort",
  ]);
  const prompt = firstString(obj, ["prompt", "Prompt", "brief", "task"]);
  const background =
    obj.run_in_background === true || obj.runInBackground === true;
  return { role, model, effort, prompt, background };
}

function childPath(item: TranscriptToolItem): string | null {
  if (item.toolKind === "execute") return null;
  const location = item.locations[0];
  if (location) return location.path;
  const title = item.title
    .replace(/^File\s+/i, "")
    .replace(/^Search\s+.+?\s+in\s+/i, "");
  return /[/\\]/.test(title) ? title : null;
}

function childTarget(item: TranscriptToolItem, cwd: string): string {
  if (item.toolKind === "execute") {
    if (
      item.input &&
      typeof item.input === "object" &&
      "CommandLine" in item.input &&
      typeof (item.input as { CommandLine?: unknown }).CommandLine === "string"
    ) {
      return (item.input as { CommandLine: string }).CommandLine;
    }
    return item.title;
  }
  const path = childPath(item);
  if (path) return cwd ? relativeWorkspacePath(cwd, path) : path;
  return item.title;
}

function ChildOutputBlock({ output }: { output: ToolOutput }) {
  if ("terminal" in output) {
    return (
      <pre className="conversation-tool-output">{output.terminal.output}</pre>
    );
  }
  return (
    <pre className="conversation-tool-output">
      {"text" in output ? output.text.text : output.diff.unifiedDiff}
    </pre>
  );
}

function SubagentLocationLink({
  location,
  onOpen,
  onOpenExternal,
}: {
  location: FileLocation;
  onOpen: (path: string) => void;
  onOpenExternal: (path: string) => void;
}) {
  const tr = useT();
  const displayPath = `${location.path}${location.line ? `:${location.line}` : ""}`;
  return (
    <button
      type="button"
      className="conversation-file-link"
      title={tr("md.ctrlClickEditor", { path: displayPath })}
      onClick={(event) => {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) onOpenExternal(location.path);
        else onOpen(location.path);
      }}
    >
      {location.path}
      {location.line !== null && <span>:{location.line}</span>}
    </button>
  );
}

function SubagentChildStep({
  parentId,
  childIndex,
  child,
  cwd,
  openFiles,
  openExternal,
}: {
  parentId: string;
  childIndex: number;
  child: TranscriptToolItem;
  cwd: string;
  openFiles: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const tr = useT();
  const [expanded, setExpanded] = useState(false);
  const Icon = CHILD_TOOL_ICONS[child.toolKind];
  const path = childPath(child);
  const target = childTarget(child, cwd);
  const hasDetails =
    child.input != null || child.output !== null || child.locations.length > 0;

  const onPathClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      openExternal(path ?? "");
    } else if (path) {
      openFiles(path);
    } else if (hasDetails) {
      setExpanded((value) => !value);
    }
  };

  return (
    <li
      className="conversation-subagent-step"
      data-status={child.status}
      data-expanded={expanded}
    >
      <div className="conversation-subagent-step-row">
        <Icon
          size={12}
          className="conversation-subagent-step-icon"
          aria-hidden="true"
        />
        <span className="conversation-subagent-step-kind">
          {childToolLabel(child.toolKind, child.status)}
        </span>
        {path ? (
          <button
            type="button"
            className="conversation-tool-target conversation-file-link"
            title={tr("md.ctrlClickEditor", { path })}
            onClick={onPathClick}
          >
            <HighlightedText
              itemId={parentId}
              field={`child:${childIndex}:target`}
              text={target}
            />
          </button>
        ) : (
          <button
            type="button"
            className="conversation-tool-target"
            onClick={() => hasDetails && setExpanded((value) => !value)}
            aria-expanded={hasDetails ? expanded : undefined}
          >
            <HighlightedText
              itemId={parentId}
              field={`child:${childIndex}:target`}
              text={target}
            />
          </button>
        )}
        <span className="conversation-subagent-step-status">
          <StatusGlyph status={child.status} />
        </span>
        {hasDetails && (
          <button
            type="button"
            className="conversation-tool-chevron"
            aria-label={
              expanded
                ? tr("conversation.view.collapseToolDetails")
                : tr("conversation.view.expandToolDetails")
            }
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronRight size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      {expanded && hasDetails && (
        <div className="conversation-tool-details">
          {child.input != null && (
            <details>
              <summary>{tr("conversation.view.toolInput")}</summary>
              <pre>{JSON.stringify(child.input, null, 2)}</pre>
            </details>
          )}
          {child.output && <ChildOutputBlock output={child.output} />}
          {child.locations.length > 0 && (
            <div className="conversation-tool-locations">
              {child.locations.map((location) => (
                <SubagentLocationLink
                  key={`${location.path}:${location.line ?? ""}`}
                  location={location}
                  onOpen={openFiles}
                  onOpenExternal={openExternal}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** Dedicated collapsible card presenting a delegated subagent run and its nested child steps. */
export function SubagentCard({
  item,
  taskId,
  cwd,
  workspaceId,
  defaultExpanded = false,
  resetKey,
  focusRequest,
  openFiles,
  openExternal,
}: {
  item: TranscriptToolItem;
  taskId?: string;
  cwd: string;
  workspaceId?: string | null;
  defaultExpanded?: boolean;
  resetKey?: ConversationDensity;
  focusRequest?: number;
  openFiles: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const tr = useT();
  const [overrideExpanded, setOverrideExpanded] = useState<boolean>();
  const prevResetKey = useRef(resetKey);
  useEffect(() => {
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey;
      setOverrideExpanded(undefined);
    }
  }, [resetKey]);
  useEffect(() => {
    if (focusRequest !== undefined) setOverrideExpanded(true);
  }, [focusRequest]);

  const active = item.status === "inProgress" || item.status === "pending";
  const children = item.children ?? [];
  const meta = extractSubagentMeta(item.input);
  const expanded = overrideExpanded ?? defaultExpanded;

  const latestActiveChild =
    [...children]
      .reverse()
      .find(
        (child) => child.status === "inProgress" || child.status === "pending",
      ) ?? children.at(-1);

  const modelChip = meta.model
    ? meta.effort
      ? `${meta.model} · ${meta.effort}`
      : meta.model
    : meta.effort;

  const showRoleBadge =
    meta.role && !item.title.toLowerCase().startsWith(meta.role.toLowerCase());
  const badgeText = showRoleBadge
    ? meta.role
    : tr("conversation.subagent.badge");

  return (
    <section
      className="conversation-subagent"
      data-status={item.status}
      data-expanded={expanded}
      data-tool-item={item.id}
      aria-label={`${tr("conversation.subagent.badge")}: ${item.title}`}
    >
      <button
        type="button"
        className="conversation-subagent-header"
        aria-expanded={expanded}
        aria-label={`${
          expanded
            ? tr("conversation.subagent.collapseAria")
            : tr("conversation.subagent.expandAria")
        }: ${item.title}`}
        onClick={() => setOverrideExpanded(!expanded)}
      >
        <span className="conversation-subagent-icon" aria-hidden="true">
          <Bot size={14} />
        </span>
        <span className="conversation-subagent-badge">{badgeText}</span>
        <span className="conversation-subagent-title">
          <HighlightedText itemId={item.id} field="target" text={item.title} />
        </span>
        {modelChip && (
          <span className="conversation-subagent-chip">{modelChip}</span>
        )}
        {meta.background && (
          <span className="conversation-subagent-chip">
            {tr("conversation.subagent.background")}
          </span>
        )}
        <span className="conversation-subagent-right">
          {children.length > 0 && (
            <span className="conversation-subagent-count">
              {tr("conversation.subagent.stepCount", {
                count: children.length,
              })}
            </span>
          )}
          {active && <SubagentElapsed startedAt={item.ts} />}
          <span className="conversation-subagent-status">
            <StatusGlyph status={item.status} />
          </span>
          <ChevronRight
            size={13}
            className="conversation-subagent-chevron"
            aria-hidden="true"
          />
        </span>
      </button>

      {!expanded && active && (
        <div className="conversation-subagent-live">
          {latestActiveChild ? (
            <>
              <Clock3 size={11} aria-hidden="true" />
              <span className="conversation-subagent-live-kind">
                {childToolLabel(
                  latestActiveChild.toolKind,
                  latestActiveChild.status,
                )}
              </span>
              <span className="conversation-subagent-live-target">
                {childTarget(latestActiveChild, cwd)}
              </span>
            </>
          ) : (
            <span>{tr("conversation.subagent.runningHint")}</span>
          )}
        </div>
      )}

      {expanded && (
        <div className="conversation-subagent-body">
          {meta.prompt && (
            <details
              className="conversation-subagent-section"
              open={
                defaultExpanded ||
                (children.length === 0 && item.output === null)
              }
            >
              <summary>{tr("conversation.subagent.promptTitle")}</summary>
              <div className="conversation-subagent-prompt">
                <HighlightedText
                  itemId={item.id}
                  field="prompt"
                  text={meta.prompt}
                />
              </div>
            </details>
          )}

          {children.length > 0 && (
            <div className="conversation-subagent-steps-wrap">
              <div className="conversation-subagent-section-label">
                {tr("conversation.subagent.stepsTitle", {
                  count: children.length,
                })}
              </div>
              <ol className="conversation-subagent-steps">
                {children.map((child, childIndex) => (
                  <SubagentChildStep
                    key={child.id}
                    parentId={item.id}
                    childIndex={childIndex}
                    child={child}
                    cwd={cwd}
                    openFiles={openFiles}
                    openExternal={openExternal}
                  />
                ))}
              </ol>
            </div>
          )}

          {item.output && (
            <div className="conversation-subagent-result-wrap">
              <div className="conversation-subagent-section-label">
                {tr("conversation.subagent.resultTitle")}
              </div>
              {"text" in item.output ? (
                <div className="conversation-subagent-result">
                  <Markdown
                    compact
                    imageContext={
                      taskId ? { taskId, cwd, workspaceId } : undefined
                    }
                    onOpenFile={(path) =>
                      openFiles(relativeWorkspacePath(cwd, path))
                    }
                    onOpenExternal={openExternal}
                  >
                    {item.output.text.text}
                  </Markdown>
                </div>
              ) : (
                <ChildOutputBlock output={item.output} />
              )}
            </div>
          )}

          {item.locations.length > 0 && (
            <div className="conversation-tool-locations">
              {item.locations.map((location) => (
                <SubagentLocationLink
                  key={`${location.path}:${location.line ?? ""}`}
                  location={location}
                  onOpen={openFiles}
                  onOpenExternal={openExternal}
                />
              ))}
            </div>
          )}

          {item.input != null && (
            <details className="conversation-subagent-section conversation-subagent-raw">
              <summary>{tr("conversation.subagent.rawInputTitle")}</summary>
              <pre>{JSON.stringify(item.input, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
