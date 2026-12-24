import type {
  ContentBlock,
  ConversationDensity,
  FileChangeKind,
  FileLocation,
  PlanEntry,
  Task,
  TaskStatus,
  ToolKind,
  ToolOutput,
  ToolStatus,
} from "@braid/protocol-ts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDot,
  CircleX,
  Clock3,
  Copy,
  FileDiff,
  FilePlus2,
  FileSymlink,
  FileText,
  FileX2,
  GitFork,
  Globe2,
  Info,
  Layers,
  ListChecks,
  LoaderCircle,
  type LucideIcon,
  MessageSquare,
  Pencil,
  Pin,
  Plug,
  Search,
  SquareTerminal,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  type ComponentType,
  type MouseEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Markdown } from "../../components/markdown/LazyMarkdown";
import {
  Button,
  Dialog,
  EmptyState,
  Skeleton,
  Textarea,
  Tooltip,
  TooltipProvider,
  toast,
} from "../../components/ui";
import { t, useI18n, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import {
  useIsContextPinned,
  usePinnedContextStore,
} from "../../stores/pinned-context";
import { useProvidersStore } from "../../stores/providers";
import { canPrompt } from "../../stores/queue";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import {
  type PendingPermissionItem,
  type TranscriptAgentItem,
  type TranscriptErrorItem,
  type TranscriptFileItem,
  type TranscriptItem,
  type TranscriptNoticeItem,
  type TranscriptPermissionItem,
  type TranscriptPlanItem,
  type TranscriptQuestionItem,
  type TranscriptReasoningItem,
  type TranscriptToolItem,
  type TranscriptTurnSeparatorItem,
  type TranscriptUserItem,
  useTranscript,
  useTranscriptStore,
} from "../../stores/transcript";
import { useSelectedTask, useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { ApprovalCard } from "../approvals";
import { prefersArtifactsPreview } from "../artifacts/artifacts";
import { attachmentPath } from "../composer/attachments";
import { ImageAttachmentPreview } from "../composer/PromptEditor";
import { relativePath } from "../composer/prompt";
import { ConversationFindBar } from "./ConversationFindBar";
import { ConversationScrollbar } from "./ConversationScrollbar";
import {
  applyFindDomHighlights,
  buildConversationFindMatches,
  CONVERSATION_FIND_DEBOUNCE_MS,
  ConversationFindContext,
  type ConversationFindHighlightState,
  clearFindDomHighlights,
  useFindTextHighlight,
} from "./find";
import { LoadEarlierBar } from "./LoadEarlierBar";
import { PlanArtifactBanner } from "./PlanArtifactBanner";
import { QuestionCard } from "./QuestionCard";
import {
  buildConversationRows,
  type ConversationRow,
  relativeWorkspacePath,
  summarizeActivityGroup,
  taskTool,
} from "./rows";
import {
  resolveTaskSshHostId,
  SshReconnectBar,
  useSshReconnectMonitor,
} from "./SshReconnectBar";
import { SubagentCard } from "./SubagentCard";
import { TurnTimelineRail } from "./TurnTimelineRail";
import {
  extractTurnAnchors,
  findActiveTurnIndex,
  formatTurnDateTime,
  type TurnAnchor,
  userMessageText,
} from "./turn-timeline";
import "./conversation.css";

export { relativeWorkspacePath };

export interface ApprovalCardProps {
  taskId: string;
  taskTitle: string;
  provider: string;
  requestId: string;
  itemId: string | null;
  title: string;
  detail: string | null;
  options: TranscriptPermissionItem["options"];
  requestedAt: number;
  resolution: TranscriptPermissionItem["resolution"];
}

const ApprovalCardView =
  ApprovalCard as unknown as ComponentType<ApprovalCardProps>;

interface ScrollSnapshot {
  top: number;
  following: boolean;
  atSeq: number;
}

interface RestoreSnapshot extends ScrollSnapshot {
  taskId: string;
}

const taskScrollPositions = new Map<string, ScrollSnapshot>();
const FOLLOW_THRESHOLD_PX = 80;

/** Counts new presentation rows, including a group only when its first item is new. */
export function countNewConversationRows(
  rows: readonly ConversationRow[],
  afterSeq: number,
) {
  return rows.filter(
    ({ items }) =>
      items.length > 0 &&
      items.every((item) => (item.firstSeq ?? item.seq) > afterSeq),
  ).length;
}
const COPY_CONFIRM_MS = 900;
const SEARCH_HIGHLIGHT_MS = 1800;

function useTaskForView(taskId: string | undefined): Task | undefined {
  const selected = useSelectedTask();
  const override = useTasksStore((state) =>
    taskId ? state.tasks.find((task) => task.id === taskId) : undefined,
  );
  return taskId ? override : selected;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function basename(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts.at(-1) ?? path;
}

function changeLetter(change: FileChangeKind): string {
  if (change === "added") return "A";
  if (change === "deleted") return "D";
  if (change === "modified") return "M";
  return "R";
}

function changeIcon(change: FileChangeKind): LucideIcon {
  if (change === "added") return FilePlus2;
  if (change === "deleted") return FileX2;
  if (change === "modified") return FileDiff;
  return FileSymlink;
}

function diffCounts(diff: string | null): {
  additions: number;
  deletions: number;
} {
  if (!diff) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${Math.floor(durationMs / 60_000)}m ${Math.round(
    (durationMs % 60_000) / 1000,
  )}s`;
}

function formatTokenCount(value: number): string {
  if (value < 1000) return String(value);
  return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`;
}

function matchesSearchSeq(
  item: TranscriptItem,
  seq: number | undefined,
): boolean {
  return seq !== undefined && (item.seq === seq || item.firstSeq === seq);
}

function groupCoversSearchSeq(row: ConversationRow, seq: number): boolean {
  return (
    row.grouped &&
    row.items.some((item) => (item.firstSeq ?? item.seq) <= seq) &&
    row.items.some((item) => item.seq >= seq)
  );
}

/**
 * Renders one transcript text field with `<mark>` highlights for the active
 * find query. `offset` shifts the field when only a slice is rendered, so
 * truncated previews stay aligned with the match offsets.
 */
function FindText({
  itemId,
  field,
  text,
  offset = 0,
}: {
  itemId: string;
  field: string;
  text: string;
  offset?: number;
}) {
  const highlight = useFindTextHighlight(itemId, field, text, offset);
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

function rowEstimate(
  row: ConversationRow | undefined,
  density: ConversationDensity,
): number {
  if (!row) return 40;
  if (row.kind === "activityGroup") return 34;
  if (row.kind === "toolGroup") return 32;
  const item = row.items[0];
  const detailed = density === "detailed";
  switch (item.kind) {
    case "user":
      return item.content.some((block) => "image" in block) ? 152 : 76;
    case "agent":
      // Most streamed messages are one or two lines; dynamic measurement
      // corrects unusually long Markdown after it mounts.
      return 56;
    case "reasoning":
      return detailed ? 110 : 28;
    case "tool":
      if (item.toolKind === "subagent") return detailed ? 164 : 52;
      if (detailed) return 140;
      return item.toolKind === "execute" ? 34 : 30;
    case "file":
      return 32;
    case "plan":
      return 118;
    case "permission":
      return 150;
    case "question":
      return item.resolution
        ? 72
        : Math.max(180, 110 + item.questions.length * 130);
    case "error":
      return 74;
    case "notice":
      return 28;
    case "turnSeparator":
      return 28;
  }
}

function CopyMessageButton({
  text,
  agent = false,
  image,
}: {
  text: string;
  agent?: boolean;
  image?: UserImage;
}) {
  const tr = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy() {
    try {
      if (image) {
        const png = imageForClipboard(image);
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": png }),
        ]);
      } else {
        await navigator.clipboard.writeText(text);
      }
      toast(tr("conversation.view.copiedMessage"));
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(
        () => setCopied(false),
        COPY_CONFIRM_MS,
      );
    } catch {
      toast(tr("common.copyFailed"), "error");
    }
  }
  return (
    <Tooltip
      content={
        agent
          ? tr("conversation.view.copyMarkdown")
          : tr("conversation.view.copyMessage")
      }
    >
      <button
        type="button"
        className="conversation-row-icon-button"
        aria-label={
          agent
            ? tr("conversation.view.copyReply")
            : tr("conversation.view.copyMessage")
        }
        onClick={() => void copy()}
      >
        {copied ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
      </button>
    </Tooltip>
  );
}

function PinContextButton({
  taskId,
  itemId,
  seq,
  speakerRole,
  text,
}: {
  taskId: string;
  itemId: string;
  seq: number;
  speakerRole: "user" | "agent";
  text: string;
}) {
  const tr = useT();
  const pinned = useIsContextPinned(taskId, itemId);
  const label = pinned
    ? tr("handoff.pin.unpinContext")
    : tr("handoff.pin.pinContext");
  const disabled = !text.trim();

  function toggle() {
    if (disabled) return;
    const next = usePinnedContextStore.getState().togglePin(taskId, {
      itemId,
      seq,
      role: speakerRole,
      text,
    });
    toast(
      next ? tr("handoff.pin.pinnedToast") : tr("handoff.pin.unpinnedToast"),
    );
  }

  return (
    <Tooltip content={label}>
      <button
        type="button"
        className="conversation-row-icon-button"
        aria-label={label}
        aria-pressed={pinned}
        data-pinned={pinned || undefined}
        disabled={disabled}
        style={
          pinned
            ? {
                color: "var(--accent)",
                background: "var(--bg-selected)",
              }
            : undefined
        }
        onClick={toggle}
      >
        <Pin
          size={14}
          aria-hidden="true"
          fill={pinned ? "currentColor" : "none"}
        />
      </button>
    </Tooltip>
  );
}

function UserContent({
  itemId,
  text,
  openFiles,
  openExternal,
}: {
  itemId: string;
  text: string;
  openFiles: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const tr = useT();
  let offset = 0;
  return (
    <div className="conversation-user-text">
      {text.split(/(@[^\s，。；、]+)/g).map((segment) => {
        const key = `${offset}:${segment}`;
        const segmentOffset = offset;
        offset += segment.length;
        return segment.startsWith("@") ? (
          <button
            type="button"
            className="conversation-user-path"
            key={key}
            title={tr("md.ctrlClickEditor", { path: segment.slice(1) })}
            onClick={(event) => {
              const path = segment.slice(1);
              if (event.ctrlKey || event.metaKey) openExternal(path);
              else openFiles(path);
            }}
          >
            <FindText
              itemId={itemId}
              field="text"
              text={segment}
              offset={segmentOffset}
            />
          </button>
        ) : (
          <span key={key}>
            <FindText
              itemId={itemId}
              field="text"
              text={segment}
              offset={segmentOffset}
            />
          </span>
        );
      })}
    </div>
  );
}

type UserImage = Extract<ContentBlock, { image: unknown }>["image"];

async function imageForClipboard(image: UserImage): Promise<Blob> {
  const binary = atob(image.dataBase64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const blob = new Blob([bytes], { type: image.mimeType });
  if (image.mimeType === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error(t("conversation.view.convertImageError"));
    context.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) =>
      canvas.toBlob((png) =>
        png
          ? resolve(png)
          : reject(new Error(t("conversation.view.convertImageError"))),
      ),
    );
  } finally {
    bitmap.close();
  }
}

const REMOTE_UPLOADED_ATTACHMENT_RE =
  /^\/(?:[^/\0]+\/)*\.braid\/attachments\/[0-9A-HJKMNP-TV-Z]{26}\/[^/\0]+$/;

function UserAttachment({
  path,
  cwd,
  openExternal,
}: {
  path: string;
  cwd?: string;
  openExternal: (path: string) => void;
}) {
  const tr = useT();
  const normalized = attachmentPath(path, cwd);
  const workspacePath = cwd ? relativePath(normalized) : undefined;
  const remoteUploadedPath = REMOTE_UPLOADED_ATTACHMENT_RE.test(
    path.trim().replace(/\\/g, "/"),
  )
    ? path.trim().replace(/\\/g, "/")
    : undefined;
  async function open(event: MouseEvent<HTMLButtonElement>) {
    if (workspacePath) {
      if (event.ctrlKey || event.metaKey) openExternal(workspacePath);
      else
        useUiStore.getState().openRightPanel("files", { path: workspacePath });
      return;
    }
    if (remoteUploadedPath) {
      useUiStore
        .getState()
        .openRightPanel("files", { path: remoteUploadedPath });
      return;
    }
    try {
      await navigator.clipboard.writeText(path);
      toast(tr("conversation.view.copiedFilePath"));
    } catch {
      toast(tr("common.copyFailed"), "error");
    }
  }
  return (
    <button
      type="button"
      className="conversation-attachment"
      title={path}
      onClick={(event) => void open(event)}
    >
      <FileText size={12} aria-hidden="true" />
      <span>{basename(normalized)}</span>
    </button>
  );
}

const UserRow = memo(function UserRow({
  item,
  taskId,
  cwd,
  editable,
  onEdit,
  onResize,
  openFiles,
  openExternal,
}: {
  item: TranscriptUserItem;
  taskId: string;
  cwd?: string;
  editable: boolean;
  onEdit: (item: TranscriptUserItem) => void;
  onResize: (body: HTMLElement | null, expanded: boolean) => void;
  openFiles: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const { locale, t: tr } = useI18n();
  const text = userMessageText(item.content);
  const images = item.content.flatMap((block, index) =>
    "image" in block ? [{ image: block.image, index }] : [],
  );
  const files = item.content.flatMap((block, index) =>
    "fileRef" in block ? [{ path: block.fileRef.path, index }] : [],
  );
  const copyText = text.trim()
    ? text
    : files.map(({ path }) => path).join("\n");
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const lastExpanded = useRef(expanded);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if (!body || !content) return;
    const measure = () => {
      const limit = expanded ? 140 : body.clientHeight;
      setOverflow(body.scrollHeight > limit + 4);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(content);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [expanded]);
  useLayoutEffect(() => {
    if (expanded !== lastExpanded.current) {
      lastExpanded.current = expanded;
      onResize(bodyRef.current, expanded);
    }
  }, [expanded, onResize]);

  return (
    <article className="conversation-user-message">
      {images.length > 0 && (
        <div className="conversation-user-images">
          {images.map(({ image, index }, position) => (
            <ImageAttachmentPreview
              key={index}
              image={image}
              name={tr("conversation.view.imageAttachment", {
                index: position + 1,
              })}
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="conversation-attachments">
          {files.map(({ path, index }) => (
            <UserAttachment
              key={index}
              path={path}
              cwd={cwd}
              openExternal={openExternal}
            />
          ))}
        </div>
      )}
      {text.trim() && (
        <div
          className="conversation-user"
          title={tr("conversation.view.sentAt", {
            time: formatTurnDateTime(item.ts, Date.now(), locale),
          })}
        >
          {/* The adjacent button also exposes the toggle to keyboard users. */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard toggle is an adjacent button */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: preserve native text selection in the bubble */}
          <div
            className="conversation-user-body"
            data-expanded={expanded}
            data-overflow={overflow}
            ref={bodyRef}
            onClick={(event) => {
              if (
                overflow &&
                !expanded &&
                !(event.target as HTMLElement).closest("button, a") &&
                !window.getSelection()?.toString()
              )
                setExpanded(true);
            }}
          >
            <div ref={contentRef}>
              <UserContent
                itemId={item.id}
                text={text}
                openFiles={openFiles}
                openExternal={openExternal}
              />
            </div>
          </div>
          {overflow && (
            <button
              type="button"
              className="conversation-user-expand"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              <ChevronDown size={13} aria-hidden="true" />
              {expanded
                ? tr("conversation.view.collapseMessage")
                : tr("conversation.view.expandAll")}
            </button>
          )}
        </div>
      )}
      <div className="conversation-message-actions">
        {(copyText || images[0]) && (
          <CopyMessageButton
            text={copyText}
            image={copyText ? undefined : images[0]?.image}
          />
        )}
        {copyText && (
          <PinContextButton
            taskId={taskId}
            itemId={item.id}
            seq={item.seq}
            speakerRole="user"
            text={copyText}
          />
        )}
        <button
          type="button"
          className="conversation-row-icon-button"
          disabled={!editable}
          aria-label={tr("conversation.view.editAndResend")}
          title={tr("conversation.view.editAndResend")}
          onClick={() => onEdit(item)}
        >
          <Pencil size={13} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
});

function EditMessageDialog({
  item,
  task,
  close,
  onSent,
}: {
  item: TranscriptUserItem;
  task: Task;
  close: () => void;
  onSent: (next: Task) => void;
}) {
  const tr = useT();
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find(({ id }) => id === task.workspaceId),
  );
  const initialText = userMessageText(item.content);
  const [text, setText] = useState(initialText);
  const [revertFiles, setRevertFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const codex = task.provider === "codex" || task.provider.endsWith(":codex");
  const showRevert =
    !workspace?.sshHostId && (workspace?.isGit || task.worktree);
  const hasAttachments = item.content.some((block) => !("text" in block));
  const canSubmit =
    canPrompt(task.status) &&
    !task.archived &&
    (Boolean(text.trim()) || hasAttachments);

  async function submit() {
    if (!canSubmit || busy) return;
    setBusy(true);
    setError("");
    const firstText = item.content.findIndex((block) => "text" in block);
    const edited = { text: { text } };
    const content =
      text === initialText
        ? item.content
        : item.content.flatMap<(typeof item.content)[number]>(
            (block, index) => {
              if (!("text" in block)) return [block];
              return index === firstText && text.trim() ? [edited] : [];
            },
          );
    if (text !== initialText && text.trim() && firstText < 0)
      content.unshift(edited);
    try {
      const next = await api.taskEditAndResend({
        taskId: task.id,
        targetSeq: item.seq,
        content,
        revertFiles,
      });
      onSent(next);
      close();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <Dialog.Content className="conversation-edit-dialog">
        <Dialog.Title>{tr("conversation.view.editAndResend")}</Dialog.Title>
        <Dialog.Description>
          {codex
            ? tr("conversation.view.editCodexDesc")
            : tr("conversation.view.editOtherDesc")}
        </Dialog.Description>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Textarea
            aria-label={tr("conversation.view.editMessageAria")}
            rows={6}
            value={text}
            disabled={busy}
            onChange={(event) => setText(event.target.value)}
          />
          {showRevert && (
            <label
              className="conversation-edit-revert"
              title={tr("conversation.view.revertFilesTitle")}
            >
              <input
                type="checkbox"
                checked={revertFiles}
                disabled={busy}
                onChange={(event) => setRevertFiles(event.target.checked)}
              />
              {tr("conversation.view.revertFilesLabel")}
            </label>
          )}
          {error && (
            <div className="conversation-edit-error" role="alert">
              {error}
            </div>
          )}
          <div className="conversation-edit-actions">
            <Button type="button" disabled={busy} onClick={close}>
              {tr("common.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!canSubmit || busy}
            >
              {busy
                ? tr("conversation.view.resending")
                : tr("conversation.view.confirmResend")}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function isActiveTaskStatus(status: TaskStatus | undefined): boolean {
  return (
    status === "starting" ||
    status === "running" ||
    status === "awaitingApproval"
  );
}

/**
 * Returns IDs of finished `agent` messages that are the final output of an
 * already-completed turn (hiding copy/fork/timestamp actions during active
 * turns and after intermediate progress broadcasts).
 */
function collectFinalAgentActionItemIds(
  items: readonly TranscriptItem[],
  taskStatus: TaskStatus | undefined,
): Set<string> {
  const ids = new Set<string>();
  let turnEnded = !isActiveTaskStatus(taskStatus);
  let seenLaterOutput = false;

  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "turnSeparator" || item.kind === "user") {
      turnEnded = true;
      seenLaterOutput = false;
      continue;
    }
    if (item.kind === "agent") {
      if (!item.streaming && turnEnded && !seenLaterOutput) {
        ids.add(item.id);
      }
      seenLaterOutput = true;
      continue;
    }
    if (
      item.kind === "tool" ||
      item.kind === "reasoning" ||
      item.kind === "file" ||
      item.kind === "plan" ||
      item.kind === "permission" ||
      item.kind === "question"
    ) {
      seenLaterOutput = true;
    }
  }

  return ids;
}

const AgentRow = memo(function AgentRow({
  item,
  showActions,
  taskId,
  cwd,
  workspaceId,
  onResize,
  openFiles,
  openExternal,
}: {
  item: TranscriptAgentItem;
  showActions: boolean;
  taskId: string;
  cwd: string;
  workspaceId: string | null;
  onResize?: (target: HTMLElement | null, expanded: boolean) => void;
  openFiles: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const { locale, t: tr } = useI18n();
  const [forking, setForking] = useState(false);
  const articleRef = useRef<HTMLElement>(null);

  async function fork() {
    if (forking) return;
    setForking(true);
    try {
      const task = await api.taskFork(taskId, item.seq);
      useTasksStore.getState().upsert(task);
      useUiStore.getState().selectTask(task.id);
      toast(tr("conversation.view.forkedToast"));
    } catch (error) {
      toast(
        tr("conversation.view.forkFailed", { error: errorText(error) }),
        "error",
      );
    } finally {
      setForking(false);
    }
  }

  return (
    <article
      ref={articleRef}
      className="conversation-agent"
      data-streaming={item.streaming}
    >
      <Markdown
        imageContext={{ taskId, cwd, workspaceId }}
        onImageLoad={
          onResize ? () => onResize(articleRef.current, false) : undefined
        }
        onOpenFile={(path) => openFiles(relativeWorkspacePath(cwd, path))}
        onOpenExternal={openExternal}
      >
        {item.text}
      </Markdown>
      {item.streaming && (
        <span className="sr-only" role="status">
          {tr("conversation.view.streaming")}
        </span>
      )}
      {showActions && (
        <div className="conversation-message-actions">
          <CopyMessageButton text={item.text} agent />
          {item.text.trim() && (
            <PinContextButton
              taskId={taskId}
              itemId={item.id}
              seq={item.seq}
              speakerRole="agent"
              text={item.text}
            />
          )}
          <Tooltip content={tr("conversation.view.forkTooltip")}>
            <button
              type="button"
              className="conversation-row-icon-button"
              aria-label={tr("conversation.view.forkAria")}
              disabled={forking}
              onClick={() => void fork()}
            >
              <GitFork size={14} aria-hidden="true" />
            </button>
          </Tooltip>
          <time className="conversation-message-time">
            {formatTurnDateTime(item.ts, Date.now(), locale)}
          </time>
        </div>
      )}
    </article>
  );
});

function ReasoningRow({
  item,
  defaultExpanded = false,
  resetKey,
  focusRequest,
}: {
  item: TranscriptReasoningItem;
  defaultExpanded?: boolean;
  resetKey?: ConversationDensity;
  focusRequest?: number;
}) {
  const tr = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const prevResetKey = useRef(resetKey);
  useEffect(() => {
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey;
      setExpanded(defaultExpanded);
    }
  }, [defaultExpanded, resetKey]);
  useEffect(() => {
    if (focusRequest !== undefined) setExpanded(true);
  }, [focusRequest]);
  const label = item.streaming
    ? tr("conversation.view.thinking")
    : item.durationMs === null
      ? tr("conversation.view.thought")
      : tr("conversation.view.thoughtDuration", {
          duration: formatDuration(item.durationMs),
        });
  return (
    <div className="conversation-reasoning" data-streaming={item.streaming}>
      <button
        type="button"
        className="conversation-reasoning-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <ChevronRight size={13} aria-hidden="true" />
        {label}
        {item.streaming && <span className="conversation-thinking-dots" />}
      </button>
      {expanded && (
        <div className="conversation-reasoning-body">
          <Markdown compact>{item.text}</Markdown>
        </div>
      )}
    </div>
  );
}

const toolIcons: Record<ToolKind, LucideIcon> = {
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

function toolLabel(kind: ToolKind, status?: ToolStatus): string {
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
      return status === "completed"
        ? t("conversation.view.tool.subagentDone")
        : t("conversation.view.tool.subagent");
    case "other":
      return t("conversation.view.tool.other");
  }
}

function toolPath(item: TranscriptToolItem): string | null {
  if (item.toolKind === "execute") return null;
  const location = item.locations[0];
  if (location) return location.path;
  const title = item.title
    .replace(/^File\s+/i, "")
    .replace(/^Search\s+.+?\s+in\s+/i, "");
  return /[/\\]/.test(title) ? title : null;
}

function toolTarget(item: TranscriptToolItem, cwd: string): string {
  if (item.toolKind === "execute") {
    if (
      item.input &&
      typeof item.input === "object" &&
      "CommandLine" in item.input &&
      typeof item.input.CommandLine === "string"
    )
      return item.input.CommandLine;
    return item.title;
  }
  const path = toolPath(item);
  if (path) return cwd ? relativeWorkspacePath(cwd, path) : path;
  return item.title;
}

function ToolStatusIcon({ status }: { status: ToolStatus }) {
  const tr = useT();
  if (status === "inProgress")
    return (
      <LoaderCircle
        size={13}
        className="spin"
        role="img"
        aria-label={tr("conversation.view.toolStatus.inProgress")}
      />
    );
  if (status === "completed")
    return (
      <CheckCircle2
        size={13}
        role="img"
        aria-label={tr("conversation.view.toolStatus.completed")}
      />
    );
  if (status === "failed")
    return (
      <CircleX
        size={13}
        role="img"
        aria-label={tr("conversation.view.toolStatus.failed")}
      />
    );
  return (
    <Clock3
      size={13}
      role="img"
      aria-label={tr("conversation.view.toolStatus.pending")}
    />
  );
}

function useRunningClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function clockText(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const sec = String(total % 60).padStart(2, "0");
  const min = String(Math.floor(total / 60) % 60).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  return hours ? `${hours}:${min}:${sec}` : `${min}:${sec}`;
}

function ToolTimer({ item }: { item: TranscriptToolItem }) {
  const tr = useT();
  const now = useRunningClock(true);
  return (
    <span
      className="conversation-tool-timer"
      title={tr("conversation.view.elapsedTime")}
    >
      {clockText((now - item.ts) / 1000)}
    </span>
  );
}

function ScheduleLabel({
  item,
  schedule,
}: {
  item: TranscriptToolItem;
  schedule: Extract<
    NonNullable<ReturnType<typeof taskTool>>,
    { kind: "schedule" }
  >;
}) {
  const tr = useT();
  const active = item.status === "inProgress";
  const now = useRunningClock(active);
  let label = tr("conversation.view.scheduleWait");
  if (item.status === "completed")
    label = tr("conversation.view.scheduleWaitDone");
  else if (item.status === "failed")
    label = tr("conversation.view.scheduleWaitStopped");
  else if (active && schedule.seconds !== null) {
    label += ` · ${tr("conversation.view.scheduleRemaining", {
      remaining: clockText(
        Math.ceil(schedule.seconds - (now - item.ts) / 1000),
      ),
      total: clockText(schedule.seconds),
    })}`;
  } else if (schedule.seconds !== null) {
    label += ` · ${clockText(schedule.seconds)}`;
  } else if (schedule.cron) label += ` · Cron ${schedule.cron}`;
  if (schedule.prompt) label += ` · ${schedule.prompt}`;
  return <>{label}</>;
}

function TerminalOutput({
  output,
  exitCode,
  streaming = false,
  defaultExpanded = false,
  resetKey,
}: {
  output: string;
  exitCode: number | null;
  streaming?: boolean;
  defaultExpanded?: boolean;
  resetKey?: ConversationDensity;
}) {
  const tr = useT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const preRef = useRef<HTMLPreElement>(null);
  const previousScrollHeight = useRef(0);
  const prevResetKey = useRef(resetKey);
  useEffect(() => {
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey;
      setExpanded(defaultExpanded);
    }
  }, [defaultExpanded, resetKey]);
  const lines = output.replace(/\r?\n$/, "").split("\n");
  const previewLines = streaming ? 16 : 20;
  const collapsible = lines.length > previewLines;
  const visible =
    collapsible && !expanded
      ? streaming
        ? lines.slice(-previewLines)
        : lines.slice(0, previewLines)
      : lines;
  const visibleOutput = visible.join("\n");
  useLayoutEffect(() => {
    void visibleOutput;
    const element = preRef.current;
    if (!element) return;
    // Use the prior output height so a new batch can't look like a manual
    // scroll away from the bottom before its scroll event is delivered.
    const distance =
      previousScrollHeight.current - element.scrollTop - element.clientHeight;
    if (streaming && distance < 24) element.scrollTop = element.scrollHeight;
    previousScrollHeight.current = element.scrollHeight;
  }, [visibleOutput, streaming]);
  return (
    <div className="conversation-terminal-wrap">
      <div className="conversation-terminal-head">
        <span>
          {streaming
            ? tr("conversation.view.liveOutput")
            : tr("conversation.view.terminalOutput")}
        </span>
        {exitCode !== null && (
          <span data-exit={exitCode === 0 ? "ok" : "fail"}>
            {tr("conversation.view.exitCode", { code: exitCode })}
          </span>
        )}
      </div>
      <pre ref={preRef} className="conversation-terminal">
        {visibleOutput}
      </pre>
      {collapsible && (
        <button
          type="button"
          className="conversation-terminal-expand"
          aria-expanded={expanded}
          onClick={() => {
            if (!expanded) previousScrollHeight.current = 0;
            setExpanded((value) => !value);
          }}
        >
          <ChevronDown size={13} aria-hidden="true" />
          {expanded
            ? tr("conversation.view.collapseOutput")
            : tr("md.expandAllLines", { count: lines.length })}
        </button>
      )}
    </div>
  );
}

function ToolOutputView({
  output,
  streaming,
  defaultExpanded = false,
  resetKey,
}: {
  output: ToolOutput;
  streaming?: boolean;
  defaultExpanded?: boolean;
  resetKey?: ConversationDensity;
}) {
  if ("terminal" in output)
    return (
      <TerminalOutput
        output={output.terminal.output}
        exitCode={output.terminal.exitCode}
        streaming={streaming}
        defaultExpanded={defaultExpanded}
        resetKey={resetKey}
      />
    );
  return (
    <pre className="conversation-tool-output">
      {"text" in output ? output.text.text : output.diff.unifiedDiff}
    </pre>
  );
}

function ToolRow({
  item,
  cwd,
  defaultExpanded = false,
  resetKey,
  focusRequest,
  openFiles,
  openExternal,
}: {
  item: TranscriptToolItem;
  cwd: string;
  defaultExpanded?: boolean;
  resetKey?: ConversationDensity;
  focusRequest?: number;
  openFiles: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const tr = useT();
  const [overrideExpanded, setExpanded] = useState<boolean>();
  const [inputOpen, setInputOpen] = useState(defaultExpanded);
  const prevResetKey = useRef(resetKey);
  useEffect(() => {
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey;
      setExpanded(undefined);
      setInputOpen(defaultExpanded);
    }
  }, [defaultExpanded, resetKey]);
  useEffect(() => {
    if (focusRequest !== undefined) setExpanded(true);
  }, [focusRequest]);
  const special = taskTool(item);
  const active = item.status === "inProgress";
  const expanded =
    overrideExpanded ??
    (defaultExpanded ||
      (active &&
        item.toolKind === "execute" &&
        resetKey !== "compact" &&
        Boolean(item.output)));
  const Icon = special?.kind === "schedule" ? Clock3 : toolIcons[item.toolKind];
  const path = special ? null : toolPath(item);
  const targetText = special ? null : toolTarget(item, cwd);
  const target =
    special?.kind === "schedule" ? (
      <ScheduleLabel item={item} schedule={special} />
    ) : special?.label ? (
      special.label
    ) : (
      <FindText itemId={item.id} field="target" text={targetText ?? ""} />
    );

  const openPathClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      openExternal(path ?? "");
    } else {
      event.preventDefault();
      if (path) openFiles(path);
      else setExpanded(!expanded);
    }
  };

  return (
    <div
      className="conversation-tool"
      data-tool-kind={item.toolKind}
      data-status={item.status}
      data-expanded={expanded}
      data-tool-item={item.id}
    >
      <div className="conversation-tool-summary">
        <Icon size={13} className="conversation-tool-icon" aria-hidden="true" />
        {!special && (
          <span className="conversation-tool-action">
            {toolLabel(item.toolKind, item.status)}
          </span>
        )}
        {path ? (
          <button
            type="button"
            className="conversation-tool-target conversation-file-link"
            title={tr("md.ctrlClickEditor", { path })}
            onClick={openPathClick}
          >
            {target}
          </button>
        ) : (
          <button
            type="button"
            className="conversation-tool-target"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            {target}
          </button>
        )}
        {!special && active && item.toolKind === "execute" && (
          <ToolTimer item={item} />
        )}
        {item.status !== "completed" && (
          <span className="conversation-tool-status">
            <ToolStatusIcon status={item.status} />
          </span>
        )}
        <button
          type="button"
          aria-label={
            expanded
              ? tr("conversation.view.collapseToolDetails")
              : tr("conversation.view.expandToolDetails")
          }
          title={
            expanded
              ? tr("conversation.view.collapseToolDetails")
              : tr("conversation.view.expandToolDetails")
          }
          className="conversation-tool-chevron"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>
      {expanded && (
        <div className="conversation-tool-details">
          {item.input != null && (
            <details
              open={inputOpen}
              onToggle={(event) => setInputOpen(event.currentTarget.open)}
            >
              <summary>{tr("conversation.view.toolInput")}</summary>
              <pre>{JSON.stringify(item.input, null, 2)}</pre>
            </details>
          )}
          {item.output && (
            <ToolOutputView
              output={item.output}
              streaming={active}
              defaultExpanded={defaultExpanded}
              resetKey={resetKey}
            />
          )}
          {item.locations.length > 0 && (
            <div className="conversation-tool-locations">
              {item.locations.map((location) => (
                <FileLocationLink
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
    </div>
  );
}

function FileLocationLink({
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

function groupLabel(group: TranscriptToolItem[]): string {
  const kind = group[0]?.toolKind;
  if (kind === "search")
    return t("conversation.view.groupSearched", { count: group.length });
  return t("conversation.view.groupRead", { count: group.length });
}

const GroupedToolRow = memo(function GroupedToolRow({
  items,
  expanded,
  onToggle,
  searchHitSeq,
  openFiles,
  openExternal,
}: {
  items: TranscriptToolItem[];
  expanded: boolean;
  onToggle: () => void;
  searchHitSeq?: number;
  openFiles: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  useT();
  const names = items
    .map((item) => toolPath(item))
    .filter((path): path is string => Boolean(path))
    .map(basename)
    .join(", ");
  const Icon = items[0]?.toolKind === "search" ? Search : FileText;
  return (
    <div className="conversation-tool-group">
      <button
        type="button"
        className="conversation-tool-group-summary"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <Icon size={14} aria-hidden="true" />
        <span>{groupLabel(items)}</span>
        <span className="conversation-tool-group-names">{names}</span>
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      {expanded && (
        <ul className="conversation-tool-group-list">
          {items.map((item) => {
            const path = toolPath(item);
            return (
              <li
                key={item.id}
                data-search-hit={
                  matchesSearchSeq(item, searchHitSeq) || undefined
                }
              >
                {path ? (
                  <FileLocationLink
                    location={{ path, line: item.locations[0]?.line ?? null }}
                    onOpen={openFiles}
                    onOpenExternal={openExternal}
                  />
                ) : (
                  <span>{item.title}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});

function FileChangeRow({
  item,
  openChanges,
  openExternal,
}: {
  item: TranscriptFileItem;
  openChanges: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const tr = useT();
  const Icon = changeIcon(item.change);
  const counts = diffCounts(item.unifiedDiff);
  return (
    <button
      type="button"
      className="conversation-file-change"
      title={tr("md.ctrlClickEditor", { path: item.path })}
      onClick={(event) => {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) openExternal(item.path);
        else openChanges(item.path);
      }}
    >
      <Icon size={14} aria-hidden="true" />
      <span
        className="conversation-change-letter"
        data-change={changeLetter(item.change)}
      >
        {changeLetter(item.change)}
      </span>
      <span className="conversation-file-change-path">
        <FindText itemId={item.id} field="path" text={item.path} />
      </span>
      {(counts.additions > 0 || counts.deletions > 0) && (
        <span className="conversation-diff-stats">
          <span className="diff-add">+{counts.additions}</span>
          <span className="diff-del">−{counts.deletions}</span>
        </span>
      )}
    </button>
  );
}

function PlanStatusIcon({ entry }: { entry: PlanEntry }) {
  if (entry.status === "completed")
    return <CircleCheck size={14} aria-hidden="true" />;
  if (entry.status === "inProgress")
    return <CircleDot size={14} aria-hidden="true" />;
  return <Circle size={14} aria-hidden="true" />;
}

function PlanRow({ item }: { item: TranscriptPlanItem }) {
  const tr = useT();
  return (
    <section
      className="conversation-plan"
      aria-label={tr("conversation.view.plan")}
    >
      <h3>
        <ListChecks size={14} aria-hidden="true" />
        {tr("conversation.view.plan")}
      </h3>
      <ol>
        {item.entries.map((entry, index) => (
          <li
            key={`${entry.content}:${entry.priority ?? ""}`}
            data-status={entry.status}
          >
            <PlanStatusIcon entry={entry} />
            <span>
              <FindText
                itemId={item.id}
                field={`entry:${index}`}
                text={entry.content}
              />
            </span>
            {entry.priority && (
              <small data-priority={entry.priority}>{entry.priority}</small>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function PermissionRow({
  item,
  task,
}: {
  item: TranscriptPermissionItem;
  task: Task;
}) {
  const tr = useT();
  if (item.resolution) {
    const option = item.options.find(
      (candidate) => candidate.id === item.resolution?.optionId,
    );
    return (
      <div className="conversation-permission-resolved">
        {item.resolution.byPolicy ? (
          <CheckCircle2 size={14} aria-hidden="true" />
        ) : (
          <Check size={14} aria-hidden="true" />
        )}
        <span>
          {option?.label ?? item.resolution.optionId} ·{" "}
          <FindText itemId={item.id} field="title" text={item.title} />
        </span>
        <small>
          {item.resolution.byPolicy
            ? tr("conversation.view.byPolicyAuto")
            : tr("conversation.view.approvalHandled")}
        </small>
      </div>
    );
  }

  return (
    <div className="conversation-approval">
      <ApprovalCardView
        taskId={task.id}
        taskTitle={task.title}
        provider={task.provider}
        requestId={item.requestId}
        itemId={item.itemId}
        title={item.title}
        detail={item.detail}
        options={item.options}
        requestedAt={item.ts}
        resolution={item.resolution}
      />
    </div>
  );
}

function QuestionRow({
  item,
  task,
}: {
  item: TranscriptQuestionItem;
  task: Task;
}) {
  return (
    <div className="conversation-question">
      <QuestionCard
        taskId={task.id}
        provider={task.provider}
        requestId={item.requestId}
        title={item.title}
        mode={item.mode}
        questions={item.questions}
        resolution={item.resolution}
      />
    </div>
  );
}

function ErrorRow({ item, task }: { item: TranscriptErrorItem; task: Task }) {
  const tr = useT();
  const [retrying, setRetrying] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const retry = async () => {
    setRetrying(true);
    try {
      await api.taskRetry(task.id);
      const updated = await api.taskGet(task.id);
      useTasksStore.getState().upsert(updated);
      toast(tr("conversation.view.retryRequested"));
    } catch (error) {
      toast(
        tr("conversation.view.retryFailed", { error: errorText(error) }),
        "error",
      );
    } finally {
      setRetrying(false);
    }
  };

  const openLog = async () => {
    try {
      toast(await api.diagnosticsRawLog(task.id));
    } catch (error) {
      toast(
        tr("conversation.header.rawLogFailed", { error: errorText(error) }),
        "error",
      );
    }
  };

  return (
    <article className="conversation-error">
      <AlertCircle size={15} aria-hidden="true" />
      <div className="conversation-error-body">
        <strong>{tr("conversation.view.taskFailed")}</strong>
        <p>
          <FindText itemId={item.id} field="message" text={item.message} />
        </p>
        <div className="conversation-error-actions">
          {item.recoverable && (
            <Button
              variant="danger"
              disabled={retrying}
              onClick={() => void retry()}
            >
              {retrying && (
                <LoaderCircle size={13} className="spin" aria-hidden="true" />
              )}
              {tr("common.retry")}
            </Button>
          )}
          <Button onClick={() => void openLog()}>
            {tr("conversation.view.viewLog")}
          </Button>
          {item.raw && (
            <Button
              variant="ghost"
              onClick={() => setShowRaw((value) => !value)}
            >
              {showRaw
                ? tr("conversation.view.hideRawError")
                : tr("conversation.view.rawError")}
            </Button>
          )}
        </div>
        {showRaw && item.raw && (
          <pre>
            <FindText itemId={item.id} field="raw" text={item.raw} />
          </pre>
        )}
      </div>
    </article>
  );
}

function NoticeRow({ item }: { item: TranscriptNoticeItem }) {
  const tr = useT();
  const [expanded, setExpanded] = useState(false);
  const Icon =
    item.level === "error"
      ? AlertCircle
      : item.level === "warning"
        ? AlertTriangle
        : Info;
  const collapsible = item.message.length > 88 || item.message.includes("\n");
  if (!collapsible) {
    return (
      <div className="conversation-notice" data-level={item.level}>
        <Icon size={13} aria-hidden="true" />
        <span>
          <FindText itemId={item.id} field="message" text={item.message} />
        </span>
      </div>
    );
  }
  return (
    <button
      type="button"
      className="conversation-notice conversation-notice--collapsible"
      data-level={item.level}
      data-expanded={expanded || undefined}
      aria-expanded={expanded}
      title={expanded ? tr("conversation.view.collapseNotice") : item.message}
      onClick={() => setExpanded((value) => !value)}
    >
      <Icon size={13} aria-hidden="true" />
      <span className="conversation-notice-text">
        <FindText itemId={item.id} field="message" text={item.message} />
      </span>
      <ChevronRight
        size={12}
        className="conversation-notice-chevron"
        aria-hidden="true"
      />
    </button>
  );
}

function TurnSeparatorRow({ item }: { item: TranscriptTurnSeparatorItem }) {
  const tr = useT();
  const usage = item.usage;
  return (
    <div className="conversation-turn-separator">
      <span>
        {item.stopReason === "cancelled"
          ? tr("conversation.view.turnCancelled")
          : tr("conversation.view.turnCompleted")}{" "}
        · {formatDuration(item.durationMs)}
        {usage &&
          ` · ${formatTokenCount(usage.input)} → ${formatTokenCount(
            usage.output,
          )} tokens`}
      </span>
    </div>
  );
}

const SingleItemRow = memo(
  function SingleItemRow({
    item,
    task,
    showAgentActions = false,
    defaultExpanded = false,
    resetKey,
    focusRequest,
    onEdit,
    onResize,
    openFiles,
    openChanges,
    openExternal,
  }: {
    item: TranscriptItem;
    task: Task;
    showAgentActions?: boolean;
    defaultExpanded?: boolean;
    resetKey?: ConversationDensity;
    focusRequest?: number;
    onEdit?: (item: TranscriptUserItem) => void;
    onResize?: (body: HTMLElement | null, expanded: boolean) => void;
    openFiles: (path: string) => void;
    openChanges: (path: string) => void;
    openExternal: (path: string) => void;
  }) {
    switch (item.kind) {
      case "user":
        return onEdit && onResize ? (
          <UserRow
            item={item}
            taskId={task.id}
            cwd={isScratchWorkspace(task.workspaceId) ? undefined : task.cwd}
            editable={canPrompt(task.status) && !task.archived}
            onEdit={onEdit}
            onResize={onResize}
            openFiles={openFiles}
            openExternal={openExternal}
          />
        ) : null;
      case "agent":
        return (
          <AgentRow
            item={item}
            showActions={showAgentActions}
            taskId={task.id}
            cwd={task.cwd}
            workspaceId={
              isScratchWorkspace(task.workspaceId) ? null : task.workspaceId
            }
            onResize={onResize}
            openFiles={openFiles}
            openExternal={openExternal}
          />
        );
      case "reasoning":
        return (
          <ReasoningRow
            item={item}
            defaultExpanded={defaultExpanded}
            resetKey={resetKey}
            focusRequest={focusRequest}
          />
        );
      case "tool":
        if (item.toolKind === "subagent") {
          return (
            <SubagentCard
              item={item}
              taskId={task.id}
              cwd={task.cwd}
              workspaceId={
                isScratchWorkspace(task.workspaceId) ? null : task.workspaceId
              }
              defaultExpanded={defaultExpanded}
              resetKey={resetKey}
              focusRequest={focusRequest}
              openFiles={openFiles}
              openExternal={openExternal}
            />
          );
        }
        return (
          <ToolRow
            item={item}
            cwd={task.cwd}
            defaultExpanded={defaultExpanded}
            resetKey={resetKey}
            focusRequest={focusRequest}
            openFiles={openFiles}
            openExternal={openExternal}
          />
        );
      case "file":
        return (
          <FileChangeRow
            item={item}
            openChanges={openChanges}
            openExternal={openExternal}
          />
        );
      case "plan":
        return <PlanRow item={item} />;
      case "permission":
        return <PermissionRow item={item} task={task} />;
      case "question":
        return <QuestionRow item={item} task={task} />;
      case "error":
        return <ErrorRow item={item} task={task} />;
      case "notice":
        return <NoticeRow item={item} />;
      case "turnSeparator":
        return <TurnSeparatorRow item={item} />;
    }
  },
  (previous, next) => {
    if (
      previous.item !== next.item ||
      previous.showAgentActions !== next.showAgentActions ||
      previous.defaultExpanded !== next.defaultExpanded ||
      previous.resetKey !== next.resetKey ||
      previous.focusRequest !== next.focusRequest ||
      previous.onEdit !== next.onEdit ||
      previous.onResize !== next.onResize ||
      previous.openFiles !== next.openFiles ||
      previous.openChanges !== next.openChanges ||
      previous.openExternal !== next.openExternal
    )
      return false;
    if (previous.item.kind === "user")
      return (
        previous.task.status === next.task.status &&
        previous.task.archived === next.task.archived
      );
    if (
      previous.item.kind === "permission" ||
      previous.item.kind === "question" ||
      previous.item.kind === "error"
    )
      return (
        previous.task.id === next.task.id &&
        previous.task.title === next.task.title &&
        previous.task.provider === next.task.provider
      );
    return true;
  },
);

const ActivityGroupRow = memo(function ActivityGroupRow({
  items,
  task,
  density,
  expanded,
  onToggle,
  toolFocus,
  searchHitSeq,
  openFiles,
  openChanges,
  openExternal,
}: {
  items: TranscriptItem[];
  task: Task;
  density: ConversationDensity;
  expanded: boolean;
  onToggle: () => void;
  toolFocus: { id: string; request: number } | null;
  searchHitSeq?: number;
  openFiles: (path: string) => void;
  openChanges: (path: string) => void;
  openExternal: (path: string) => void;
}) {
  const { locale, t: tr } = useI18n();
  const summary = useMemo(() => {
    void locale;
    return summarizeActivityGroup(items, task.cwd);
  }, [items, task.cwd, locale]);
  const singleStep = items.length === 1;
  return (
    <div
      className="conversation-activity-group"
      data-expanded={expanded}
      data-active={summary.active}
    >
      <button
        type="button"
        className="conversation-activity-group-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <ChevronRight
          size={13}
          className="conversation-activity-group-chevron"
          aria-hidden="true"
        />
        <span className="conversation-activity-group-icon" aria-hidden="true">
          {summary.active ? (
            <LoaderCircle size={13} className="spin" />
          ) : (
            <Layers size={13} />
          )}
        </span>
        <span className="conversation-activity-group-summary">
          {summary.text}
        </span>
        {expanded && (
          <span className="conversation-activity-group-hint">
            {tr("common.collapse")}
          </span>
        )}
      </button>
      {expanded && (
        <div className="conversation-activity-group-body">
          {items.map((item) => (
            <div
              key={item.id}
              className="conversation-activity-group-item"
              data-search-hit={
                matchesSearchSeq(item, searchHitSeq) || undefined
              }
            >
              <SingleItemRow
                item={item}
                task={task}
                defaultExpanded={singleStep}
                resetKey={density}
                focusRequest={
                  toolFocus?.id === item.id ? toolFocus.request : undefined
                }
                openFiles={openFiles}
                openChanges={openChanges}
                openExternal={openExternal}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

function ConversationSkeleton({ label }: { label: string }) {
  return (
    <div className="conversation-skeleton" role="status" aria-label={label}>
      <Skeleton />
      <Skeleton />
      <Skeleton />
      <span>{label}</span>
    </div>
  );
}

function EmptyConversation({ task }: { task: Task }) {
  const tr = useT();
  if (task.status === "starting") {
    return (
      <ConversationSkeleton
        label={tr("conversation.header.starting", { provider: task.provider })}
      />
    );
  }
  return (
    <EmptyState
      icon={<MessageSquare size={24} aria-hidden="true" />}
      title={tr("conversation.view.emptyTitle")}
    >
      <p>{tr("conversation.view.emptyDesc")}</p>
    </EmptyState>
  );
}

/** Virtualized conversation timeline for one task. */
function BackgroundTasks({
  items,
  onJump,
}: {
  items: readonly TranscriptItem[];
  onJump: (itemId: string) => void;
}) {
  const tr = useT();
  const running = items.filter(
    (item): item is TranscriptToolItem =>
      item.kind === "tool" &&
      (item.status === "inProgress" ||
        (item.toolKind === "subagent" && item.status === "pending")),
  );
  const waits = running.flatMap((item) => {
    const schedule = taskTool(item);
    return schedule?.kind === "schedule"
      ? [{ item, seconds: schedule.seconds }]
      : [];
  });
  const subagents = running.filter((item) => item.toolKind === "subagent");
  const commands = running.filter(
    (item) => item.toolKind === "execute" && !taskTool(item),
  );
  const wait = waits[0];
  const subagent = subagents[0];
  const command = commands[0];
  const now = useRunningClock(Boolean(wait || subagent || command));
  if (!wait && !subagent && !command) return null;
  return (
    <section
      className="conversation-background"
      aria-label={tr("conversation.view.backgroundTasksAria")}
    >
      {subagent && (
        <button type="button" onClick={() => onJump(subagent.id)}>
          <Bot size={14} aria-hidden="true" />
          <span>
            {tr("conversation.view.backgroundSubagents", {
              count: subagents.length,
              elapsed: clockText((now - subagent.ts) / 1000),
            })}
          </span>
        </button>
      )}
      {command && (
        <button type="button" onClick={() => onJump(command.id)}>
          <SquareTerminal size={14} aria-hidden="true" />
          <span>
            {tr("conversation.view.backgroundRunning", {
              count: commands.length,
              elapsed: clockText((now - command.ts) / 1000),
            })}
          </span>
        </button>
      )}
      {wait && (
        <button type="button" onClick={() => onJump(wait.item.id)}>
          <Clock3 size={14} aria-hidden="true" />
          <span>
            {tr("conversation.view.backgroundWaits", { count: waits.length })}
            {wait.seconds !== null
              ? tr("conversation.view.backgroundRemaining", {
                  remaining: clockText(
                    Math.ceil(wait.seconds - (now - wait.item.ts) / 1000),
                  ),
                })
              : ""}
          </span>
        </button>
      )}
    </section>
  );
}

/** Virtualized transcript for the selected task (or an explicit `taskId`, optionally in compact layout). */
export function ConversationView({
  taskId,
  compact = false,
}: {
  taskId?: string;
  compact?: boolean;
} = {}) {
  const { locale, t: tr } = useI18n();
  const task = useTaskForView(taskId);
  const activeTaskId = task?.id;
  const target = useUiStore((state) => state.pendingScrollTarget);
  const [searchHit, setSearchHit] = useState<typeof target>(null);
  const transcript = useTranscript(task?.id, task?.lastEventSeq);
  const conversationWorkspace = useWorkspacesStore((state) =>
    task
      ? state.workspaces.find((item) => item.id === task.workspaceId)
      : undefined,
  );
  const configuredSshHosts = useSshHostsStore((state) => state.hosts);
  const taskSshHostId = resolveTaskSshHostId(
    task,
    conversationWorkspace?.sshHostId,
  );
  const wakeupSshHostIds = useMemo(() => {
    const ids = new Set<string>();
    if (taskSshHostId) ids.add(taskSshHostId);
    for (const host of configuredSshHosts) {
      if (host.enabled) ids.add(host.id);
    }
    return [...ids];
  }, [taskSshHostId, configuredSshHosts]);
  const taskProviderErrored = useProvidersStore((state) => {
    if (!task || !taskSshHostId) return false;
    const info = state.providers.find((item) => item.id === task.provider);
    return info?.status === "error";
  });
  const sshReconnect = useSshReconnectMonitor({
    taskId: task?.id,
    taskHostId: taskSshHostId,
    wakeupHostIds: wakeupSshHostIds,
    providerErrored: taskProviderErrored,
  });
  const conversationDensity = useSettingsStore(
    (state) => state.settings.conversationDensity,
  );
  const items = transcript?.items;
  const rows = useMemo(
    () => buildConversationRows(items ?? [], conversationDensity),
    [items, conversationDensity],
  );
  const finalAgentActionIds = useMemo(
    () => collectFinalAgentActionItemIds(items ?? [], task?.status),
    [items, task?.status],
  );
  const turns = useMemo(
    () => extractTurnAnchors(rows, locale, transcript?.turnSummaries),
    [rows, locale, transcript?.turnSummaries],
  );
  const viewRootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollbarSyncRef = useRef<(() => void) | null>(null);
  const markReadInFlightRef = useRef<string | null>(null);
  const uiView = useUiStore((state) => state.view);
  const selectedTaskId = useUiStore((state) => state.selectedTaskId);
  const activeTaskRef = useRef<string | undefined>(undefined);
  const activeTaskIdRef = useRef<string | undefined>(undefined);
  activeTaskIdRef.current = activeTaskId;
  const followingRef = useRef(true);
  const unseenBaseRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const transcriptLastSeqRef = useRef(0);
  transcriptLastSeqRef.current = transcript?.lastSeq ?? 0;
  const rowCountRef = useRef(0);
  rowCountRef.current = rows.length;
  const restoreRef = useRef<RestoreSnapshot | null>(null);
  const restoreFrameRef = useRef<number | null>(null);
  const jumpFrame = useRef<number | null>(null);
  const lastScrollHeightRef = useRef(0);
  const prependAnchorRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const earlierRequestRef = useRef(false);
  const pendingTurnJumpRef = useRef<{
    taskId: string;
    seq: number;
    itemId: string;
  } | null>(null);
  const userScrollIntentAtRef = useRef(0);
  const expandingRowIndexRef = useRef<number | null>(null);
  const [following, setFollowing] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const [jumpedTurn, setJumpedTurn] = useState<string | null>(null);
  const [editItem, setEditItem] = useState<TranscriptUserItem | null>(null);
  const [toolFocus, setToolFocus] = useState<{
    id: string;
    request: number;
  } | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(
    {},
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findQueryDeferred, setFindQueryDeferred] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [activeFindIndex, setActiveFindIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findJumpRef = useRef<string | null>(null);

  const toggleActivityGroup = useCallback((groupKey: string) => {
    setExpandedGroups((previous) => ({
      ...previous,
      [groupKey]: !previous[groupKey],
    }));
  }, []);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => rowEstimate(rows[index], conversationDensity),
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 4,
    paddingStart: 20,
    paddingEnd: 20,
    // Scroll-only updates are applied by the virtualizer directly to row
    // transforms; React only re-renders when the visible range changes.
    directDomUpdates: true,
    directDomUpdatesMode: "transform",
    useFlushSync: false,
    useAnimationFrameWithResizeObserver: true,
  });
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
    item,
    delta,
    instance,
  ) =>
    !followingRef.current &&
    restoreRef.current === null &&
    restoreFrameRef.current === null &&
    !(expandingRowIndexRef.current === item.index && delta > 0) &&
    item.start < (instance.scrollOffset ?? 0);
  const virtualRows = virtualizer.getVirtualItems();
  const measureRows = useCallback(
    (body: HTMLElement | null, expanded: boolean) => {
      const viewport = scrollRef.current;
      // When the user expands a long message, pause auto-follow BEFORE resizing so
      // ResizeObserver/updateAfterResize never yanks the viewport past the expanded text.
      if (body && expanded && viewport && followingRef.current) {
        const bodyRect = body.getBoundingClientRect();
        const viewportRect = viewport.getBoundingClientRect();
        const overflowsViewport =
          viewport.scrollHeight > viewport.clientHeight + FOLLOW_THRESHOLD_PX ||
          bodyRect.bottom > viewportRect.bottom;
        if (overflowsViewport) {
          followingRef.current = false;
          setFollowing(false);
          lastScrollTopRef.current = viewport.scrollTop;
          lastScrollHeightRef.current = viewport.scrollHeight;
          if (activeTaskIdRef.current) {
            taskScrollPositions.set(activeTaskIdRef.current, {
              top: viewport.scrollTop,
              following: false,
              atSeq: unseenBaseRef.current,
            });
          }
        }
      }

      // IMPORTANT: Never call `virtualizer.measure()` here! It clears `itemSizeCache`
      // for ALL off-screen historical rows, collapsing `scrollHeight` back to tiny
      // estimates and clamping `scrollTop` straight to the bottom of the conversation.
      // Resize only the affected row (or mounted rows when target is unspecified).
      const targetRow = body?.closest<HTMLDivElement>(".conversation-row");
      const targetIndex = targetRow ? Number(targetRow.dataset.index) : NaN;
      const rowsToResize = targetRow
        ? [targetRow]
        : Array.from(
            viewport?.querySelectorAll<HTMLDivElement>(".conversation-row") ??
              [],
          );
      expandingRowIndexRef.current =
        expanded && Number.isFinite(targetIndex) ? targetIndex : null;
      try {
        for (const row of rowsToResize) {
          const index = Number(row.dataset.index);
          const height = Math.round(row.getBoundingClientRect().height);
          if (Number.isFinite(index) && height > 0) {
            virtualizer.resizeItem(index, height);
          }
        }
      } finally {
        expandingRowIndexRef.current = null;
      }
      scrollbarSyncRef.current?.();

      if (!body || !expanded) return;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const currentViewport = scrollRef.current;
          const index =
            body.closest<HTMLElement>(".conversation-row")?.dataset.index;
          if (!currentViewport?.contains(body) || index === undefined) return;
          if (
            body.getBoundingClientRect().top <
            currentViewport.getBoundingClientRect().top
          ) {
            followingRef.current = false;
            setFollowing(false);
            virtualizer.scrollToIndex(Number(index), { align: "start" });
          }
        });
      });
    },
    [virtualizer],
  );
  const activeTurn = following
    ? turns.at(-1)
    : (turns.find(({ itemId }) => itemId === jumpedTurn) ??
      turns[findActiveTurnIndex(turns, virtualizer.range?.startIndex ?? 0)]);

  const cancelRestoreFrame = useCallback(() => {
    if (restoreFrameRef.current !== null) {
      cancelAnimationFrame(restoreFrameRef.current);
      restoreFrameRef.current = null;
    }
  }, []);

  const interruptRestore = useCallback(() => {
    userScrollIntentAtRef.current = performance.now();
    if (restoreRef.current === null && restoreFrameRef.current === null) return;
    cancelRestoreFrame();
    restoreRef.current = null;
    const element = scrollRef.current;
    if (element) {
      lastScrollTopRef.current = element.scrollTop;
      lastScrollHeightRef.current = element.scrollHeight;
    }
  }, [cancelRestoreFrame]);

  const scheduleBottomSettle = useCallback(
    (targetTaskId: string, clearRestore: boolean) => {
      const element = scrollRef.current;
      if (!element) return;
      cancelRestoreFrame();
      const maxFrames = 8;
      const runFrame = (
        step: number,
        prevHeight: number,
        prevCount: number,
      ) => {
        restoreFrameRef.current = requestAnimationFrame(() => {
          if (activeTaskIdRef.current !== targetTaskId) {
            restoreFrameRef.current = null;
            return;
          }
          const count = rowCountRef.current;
          if (count > 0) {
            virtualizer.scrollToIndex(count - 1, { align: "end" });
          }
          if (step === 0) {
            element.scrollTop = Math.max(
              0,
              element.scrollHeight - element.clientHeight,
            );
          } else {
            element.scrollTop = element.scrollHeight;
          }
          const currentHeight = element.scrollHeight;
          lastScrollTopRef.current = element.scrollTop;
          lastScrollHeightRef.current = currentHeight;
          unseenBaseRef.current = transcriptLastSeqRef.current;

          const heightStabilized =
            step >= 1 && currentHeight === prevHeight && count === prevCount;
          if (!heightStabilized && step + 1 < maxFrames) {
            runFrame(step + 1, currentHeight, count);
            return;
          }

          restoreFrameRef.current = null;
          taskScrollPositions.set(targetTaskId, {
            top: element.scrollTop,
            following: true,
            atSeq: unseenBaseRef.current,
          });
          if (clearRestore && restoreRef.current?.taskId === targetTaskId) {
            restoreRef.current = null;
          }
        });
      };
      runFrame(0, -1, -1);
    },
    [cancelRestoreFrame, virtualizer],
  );

  useLayoutEffect(() => {
    void task?.id;
    return () => {
      if (jumpFrame.current !== null) cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = null;
      cancelRestoreFrame();
    };
  }, [task?.id, cancelRestoreFrame]);

  useEffect(() => {
    void activeTaskId;
    const element = scrollRef.current;
    if (!element) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home"
      ) {
        interruptRestore();
      }
    };
    element.addEventListener("wheel", interruptRestore, { passive: true });
    element.addEventListener("touchstart", interruptRestore, { passive: true });
    element.addEventListener("pointerdown", interruptRestore, {
      passive: true,
    });
    element.addEventListener("keydown", onKeyDown);
    return () => {
      element.removeEventListener("wheel", interruptRestore);
      element.removeEventListener("touchstart", interruptRestore);
      element.removeEventListener("pointerdown", interruptRestore);
      element.removeEventListener("keydown", onKeyDown);
    };
  }, [activeTaskId, interruptRestore]);

  useLayoutEffect(() => {
    void conversationDensity;
    virtualizer.measure();
  }, [conversationDensity, virtualizer]);

  const isScratch = task ? isScratchWorkspace(task.workspaceId) : false;

  const openFiles = useCallback(
    (path: string) => {
      const resolved = task?.cwd ? relativeWorkspacePath(task.cwd, path) : path;
      if (prefersArtifactsPreview(resolved)) {
        useUiStore.getState().openRightPanel("artifacts", { path: resolved });
        return;
      }
      useUiStore.getState().openRightPanel("files", { path: resolved });
    },
    [task?.cwd],
  );
  const openChanges = useCallback(
    (path: string) => {
      if (isScratch) {
        useUiStore.getState().openRightPanel("files", {
          path: task?.cwd ? relativeWorkspacePath(task.cwd, path) : path,
        });
        return;
      }
      useUiStore.getState().openRightPanel("changes", { path });
    },
    [isScratch, task?.cwd],
  );
  const openExternal = useCallback(
    (path: string) => {
      if (!task?.id) return;
      void api
        .taskOpenFile(task.id, relativeWorkspacePath(task.cwd, path), "editor")
        .catch((error: unknown) =>
          toast(
            tr("conversation.header.openEditorFailed", {
              error: errorText(error),
            }),
            "error",
          ),
        );
    },
    [task?.id, task?.cwd, tr],
  );

  const hasItems = (items?.length ?? 0) > 0;
  useLayoutEffect(() => {
    if (!activeTaskId) return;
    if (activeTaskRef.current !== activeTaskId) {
      activeTaskRef.current = activeTaskId;
      cancelRestoreFrame();
      if (jumpFrame.current !== null) {
        cancelAnimationFrame(jumpFrame.current);
        jumpFrame.current = null;
      }
      lastScrollTopRef.current = 0;
      lastScrollHeightRef.current = 0;
      userScrollIntentAtRef.current = 0;
      const saved = taskScrollPositions.get(activeTaskId);
      restoreRef.current = saved
        ? { taskId: activeTaskId, ...saved }
        : {
            taskId: activeTaskId,
            top: 0,
            following: true,
            atSeq: transcriptLastSeqRef.current,
          };
      followingRef.current = saved?.following ?? true;
      unseenBaseRef.current =
        saved?.following === false
          ? saved.atSeq
          : transcriptLastSeqRef.current || saved?.atSeq || 0;
    }
    const pending = restoreRef.current;
    if (!pending || pending.taskId !== activeTaskId) return;
    const element = scrollRef.current;
    if (!element) return;
    if (!transcript?.ready) {
      // Never clear restoreRef while multi-page history is still loading; keep
      // visually pinned to bottom if partial items exist and re-settle once ready.
      if (pending.following && hasItems) {
        followingRef.current = true;
        scheduleBottomSettle(activeTaskId, false);
      }
      return;
    }
    followingRef.current = pending.following;
    if (pending.following) {
      scheduleBottomSettle(activeTaskId, true);
    } else {
      cancelRestoreFrame();
      restoreFrameRef.current = requestAnimationFrame(() => {
        if (activeTaskIdRef.current !== activeTaskId) {
          restoreFrameRef.current = null;
          return;
        }
        element.scrollTop = pending.top;
        lastScrollTopRef.current = element.scrollTop;
        lastScrollHeightRef.current = element.scrollHeight;
        restoreFrameRef.current = requestAnimationFrame(() => {
          restoreFrameRef.current = null;
          if (activeTaskIdRef.current !== activeTaskId) return;
          element.scrollTop = pending.top;
          lastScrollTopRef.current = element.scrollTop;
          lastScrollHeightRef.current = element.scrollHeight;
          taskScrollPositions.set(activeTaskId, {
            top: element.scrollTop,
            following: false,
            atSeq: unseenBaseRef.current,
          });
          if (restoreRef.current?.taskId === activeTaskId) {
            restoreRef.current = null;
          }
        });
      });
    }
    return () => {
      cancelRestoreFrame();
    };
  }, [
    activeTaskId,
    cancelRestoreFrame,
    hasItems,
    scheduleBottomSettle,
    transcript?.ready,
  ]);

  useEffect(() => {
    if (!task?.id) return;
    setFollowing(followingRef.current);
    setJumpedTurn(null);
    setEditItem(null);
    setToolFocus(null);
    // Find state is per-conversation: never leak a query or highlight across
    // tasks (the case-sensitivity preference is intentionally preserved).
    setFindOpen(false);
    setFindQuery("");
    setFindQueryDeferred("");
    setActiveFindIndex(0);
    findJumpRef.current = null;
    clearFindDomHighlights();
  }, [task?.id]);

  const updateAfterResize = useCallback(() => {
    const element = scrollRef.current;
    if (
      !element ||
      restoreRef.current !== null ||
      restoreFrameRef.current !== null ||
      jumpFrame.current !== null
    ) {
      return;
    }
    if (
      !followingRef.current &&
      element.clientHeight > 0 &&
      element.scrollHeight <= element.clientHeight
    ) {
      followingRef.current = true;
      unseenBaseRef.current = transcript?.lastSeq ?? 0;
      setFollowing(true);
      setJumpedTurn(null);
      if (activeTaskId)
        taskScrollPositions.set(activeTaskId, {
          top: element.scrollTop,
          following: true,
          atSeq: unseenBaseRef.current,
        });
      return;
    }
    if (followingRef.current) {
      if (rowCountRef.current > 0) {
        virtualizer.scrollToIndex(rowCountRef.current - 1, { align: "end" });
      }
      element.scrollTop = element.scrollHeight;
      lastScrollTopRef.current = element.scrollTop;
      lastScrollHeightRef.current = element.scrollHeight;
      unseenBaseRef.current = transcript?.lastSeq ?? 0;
      if (activeTaskId)
        taskScrollPositions.set(activeTaskId, {
          top: element.scrollTop,
          following: true,
          atSeq: unseenBaseRef.current,
        });
    }
  }, [activeTaskId, transcript?.lastSeq, virtualizer]);

  const resizeCallback = useRef(updateAfterResize);
  useEffect(() => {
    const next = following
      ? 0
      : countNewConversationRows(rows, unseenBaseRef.current);
    if (next !== unseen) setUnseen(next);
  }, [rows, following, unseen]);
  useLayoutEffect(() => {
    resizeCallback.current = updateAfterResize;
    void rows;
    const frame = requestAnimationFrame(updateAfterResize);
    return () => cancelAnimationFrame(frame);
  }, [rows, updateAfterResize]);

  const hasRows = rows.length > 0;
  useLayoutEffect(() => {
    void activeTaskId;
    void hasRows;
    void transcript?.ready;
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      resizeCallback.current();
      scrollbarSyncRef.current?.();
    });
    observer.observe(element);
    const content = element.querySelector(".conversation-virtual");
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [activeTaskId, hasRows, transcript?.ready]);

  useEffect(() => {
    if (!transcript?.loadingEarlier) earlierRequestRef.current = false;
  }, [transcript?.loadingEarlier]);

  useLayoutEffect(() => {
    void transcript?.earliestSeq;
    const anchor = prependAnchorRef.current;
    const element = scrollRef.current;
    if (
      !anchor ||
      !element ||
      !transcript?.ready ||
      transcript.loadingEarlier
    ) {
      return;
    }
    const adjust = () => {
      const current = scrollRef.current;
      if (!current) return;
      const delta = current.scrollHeight - anchor.scrollHeight;
      if (delta !== 0) {
        current.scrollTop = anchor.scrollTop + delta;
        lastScrollTopRef.current = current.scrollTop;
        lastScrollHeightRef.current = current.scrollHeight;
      }
    };
    adjust();
    const frame = requestAnimationFrame(() => {
      adjust();
      prependAnchorRef.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [transcript?.earliestSeq, transcript?.loadingEarlier, transcript?.ready]);

  const requestLoadEarlier = useCallback(() => {
    if (!task?.id || earlierRequestRef.current) return;
    const current = useTranscriptStore.getState().tasks[task.id];
    if (!current?.hasMore || current.loadingEarlier) {
      earlierRequestRef.current = false;
      return;
    }
    const element = scrollRef.current;
    if (element) {
      prependAnchorRef.current = {
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
      };
    }
    earlierRequestRef.current = true;
    void useTranscriptStore.getState().loadEarlier(task.id);
  }, [task?.id]);

  const handleScrollbarScroll = useCallback(
    (nextScrollTop: number) => {
      const element = scrollRef.current;
      if (!element) return;
      interruptRestore();
      if (jumpFrame.current !== null) {
        cancelAnimationFrame(jumpFrame.current);
        jumpFrame.current = null;
      }
      const prevScrollTop = element.scrollTop;
      element.scrollTop = nextScrollTop;
      const actualTop = element.scrollTop;
      const delta = actualTop - prevScrollTop;
      lastScrollTopRef.current = actualTop;
      lastScrollHeightRef.current = element.scrollHeight;
      if (Math.abs(delta) > 0.5) setJumpedTurn(null);
      const distance = element.scrollHeight - actualTop - element.clientHeight;
      let nextFollowing = followingRef.current;
      if (delta < -1 && distance > 4) {
        nextFollowing = false;
      } else if (delta >= 0 && distance <= FOLLOW_THRESHOLD_PX) {
        nextFollowing = true;
      }
      if (nextFollowing !== followingRef.current) {
        followingRef.current = nextFollowing;
        setFollowing(nextFollowing);
        unseenBaseRef.current = transcriptLastSeqRef.current;
        setUnseen(0);
      }
      if (activeTaskIdRef.current) {
        taskScrollPositions.set(activeTaskIdRef.current, {
          top: actualTop,
          following: nextFollowing,
          atSeq: unseenBaseRef.current,
        });
      }
    },
    [interruptRestore],
  );

  const handleScroll = () => {
    const element = scrollRef.current;
    if (
      !element ||
      jumpFrame.current !== null ||
      restoreRef.current !== null ||
      restoreFrameRef.current !== null
    ) {
      return;
    }
    const scrollTop = element.scrollTop;
    const scrollHeight = element.scrollHeight;
    const delta = scrollTop - lastScrollTopRef.current;
    const heightShrank = scrollHeight < lastScrollHeightRef.current - 0.5;
    const recentUserIntent =
      performance.now() - userScrollIntentAtRef.current < 250;
    const moved = Math.abs(delta) > 0.5;
    lastScrollTopRef.current = scrollTop;
    lastScrollHeightRef.current = scrollHeight;
    if (moved) setJumpedTurn(null);
    const distance = scrollHeight - scrollTop - element.clientHeight;
    if (
      task?.id &&
      transcript?.hasMore &&
      transcript.ready &&
      !transcript.loadingEarlier &&
      scrollTop <= 24
    ) {
      requestLoadEarlier();
    }
    let nextFollowing = followingRef.current;
    if (followingRef.current) {
      if (delta < -1 && distance > 4 && !(heightShrank && !recentUserIntent)) {
        nextFollowing = false;
      }
    } else if (
      (delta > 0 || (delta === 0 && !(heightShrank && !recentUserIntent))) &&
      distance <= FOLLOW_THRESHOLD_PX
    ) {
      nextFollowing = true;
    }
    if (nextFollowing === followingRef.current) {
      if (task?.id) {
        taskScrollPositions.set(task.id, {
          top: scrollTop,
          following: nextFollowing,
          atSeq: unseenBaseRef.current,
        });
      }
      return;
    }
    followingRef.current = nextFollowing;
    setFollowing(nextFollowing);
    unseenBaseRef.current = transcript?.lastSeq ?? 0;
    setUnseen(0);
    if (task?.id) {
      taskScrollPositions.set(task.id, {
        top: scrollTop,
        following: nextFollowing,
        atSeq: unseenBaseRef.current,
      });
    }
  };

  const scrollToBottom = () => {
    const element = scrollRef.current;
    if (!element || !activeTaskId) return;
    if (jumpFrame.current !== null) {
      cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = null;
    }
    restoreRef.current = null;
    unseenBaseRef.current = transcript?.lastSeq ?? 0;
    followingRef.current = true;
    setFollowing(true);
    setUnseen(0);
    setJumpedTurn(null);
    // Jumping is deliberate: a smooth scroll across thousands of virtual rows
    // can monopolize the main thread for several seconds.
    if (rows.length > 0) {
      virtualizer.scrollToIndex(rows.length - 1, { align: "end" });
    }
    element.scrollTop = element.scrollHeight;
    lastScrollTopRef.current = element.scrollTop;
    lastScrollHeightRef.current = element.scrollHeight;
    taskScrollPositions.set(activeTaskId, {
      top: element.scrollTop,
      following: true,
      atSeq: unseenBaseRef.current,
    });
    scheduleBottomSettle(activeTaskId, false);
  };

  function jumpToRow(turn: TurnAnchor) {
    if (turn.rowIndex >= 0) {
      pendingTurnJumpRef.current = null;
      jumpToIndex(turn.rowIndex, turn.itemId);
      return;
    }
    if (!activeTaskId || turn.seq === undefined) return;
    cancelRestoreFrame();
    restoreRef.current = null;
    prependAnchorRef.current = null;
    if (jumpFrame.current !== null) {
      cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = null;
    }
    followingRef.current = false;
    unseenBaseRef.current = transcript?.lastSeq ?? 0;
    setFollowing(false);
    setUnseen(0);
    setJumpedTurn(turn.itemId);
    pendingTurnJumpRef.current = {
      taskId: activeTaskId,
      seq: turn.seq,
      itemId: turn.itemId,
    };
    void useTranscriptStore.getState().loadUntilSeq(activeTaskId, turn.seq);
  }

  const jumpToIndex = useCallback(
    (
      index: number,
      turnId: string | null,
      options?: {
        toolId?: string;
        search?: boolean;
        align?: "start" | "center";
      },
    ) => {
      const element = scrollRef.current;
      if (!activeTaskId || !element) return;
      cancelRestoreFrame();
      restoreRef.current = null;
      if (jumpFrame.current !== null) cancelAnimationFrame(jumpFrame.current);
      followingRef.current = false;
      unseenBaseRef.current = transcript?.lastSeq ?? 0;
      setFollowing(false);
      setUnseen(0);
      setJumpedTurn(
        turnId ?? turns[findActiveTurnIndex(turns, index)]?.itemId ?? null,
      );
      const align = options?.align ?? "start";
      virtualizer.scrollToIndex(index, { align });
      jumpFrame.current = requestAnimationFrame(() => {
        // Mounted rows have now been measured by the virtualizer.
        virtualizer.scrollToIndex(index, { align });
        jumpFrame.current = requestAnimationFrame(() => {
          jumpFrame.current = null;
          if (options?.search) {
            element
              .querySelector<HTMLElement>('[data-search-hit="true"]')
              ?.scrollIntoView?.({ block: "nearest" });
          }
          if (options?.toolId) {
            const steps =
              element.querySelectorAll<HTMLElement>("[data-tool-item]");
            Array.from(steps)
              .find(({ dataset }) => dataset.toolItem === options.toolId)
              ?.scrollIntoView?.({ block: "nearest" });
          }
          lastScrollTopRef.current = element.scrollTop;
          taskScrollPositions.set(activeTaskId, {
            top: element.scrollTop,
            following: false,
            atSeq: unseenBaseRef.current,
          });
        });
      });
    },
    [activeTaskId, cancelRestoreFrame, transcript?.lastSeq, turns, virtualizer],
  );

  useLayoutEffect(() => {
    const pending = pendingTurnJumpRef.current;
    if (!pending) return;
    if (activeTaskId !== pending.taskId) {
      pendingTurnJumpRef.current = null;
      return;
    }
    if (!transcript?.ready) return;
    const match = turns.find(
      (item) =>
        item.rowIndex >= 0 &&
        (item.itemId === pending.itemId || item.seq === pending.seq),
    );
    if (match) {
      pendingTurnJumpRef.current = null;
      jumpToIndex(match.rowIndex, match.itemId);
      return;
    }
    if (!transcript.loadingEarlier && !transcript.hasMore) {
      pendingTurnJumpRef.current = null;
    }
  }, [
    activeTaskId,
    jumpToIndex,
    transcript?.hasMore,
    transcript?.loadingEarlier,
    transcript?.ready,
    turns,
  ]);

  useLayoutEffect(() => {
    if (!target || activeTaskId !== target.taskId || !transcript?.ready) return;
    if (transcript.lastSeq < target.seq) return;
    if (
      transcript.hasMore &&
      transcript.earliestSeq > 0 &&
      target.seq < transcript.earliestSeq
    ) {
      if (!transcript.loadingEarlier) {
        prependAnchorRef.current = null;
        void useTranscriptStore
          .getState()
          .loadUntilSeq(target.taskId, target.seq);
      }
      return;
    }

    let index = rows.findIndex((row) =>
      row.items.some((item) => matchesSearchSeq(item, target.seq)),
    );
    if (index < 0) {
      index = rows.findIndex((row) => groupCoversSearchSeq(row, target.seq));
    }
    const row = rows[index];
    if (row) {
      if (row.grouped) {
        setExpandedGroups((previous) => ({
          ...previous,
          [`${activeTaskId}:${row.key}`]: true,
        }));
      }
      setSearchHit(target);
      jumpToIndex(index, null, { search: true });
    }
    useUiStore.getState().clearPendingScrollTarget(target.nonce);
  }, [
    activeTaskId,
    jumpToIndex,
    rows,
    target,
    transcript?.earliestSeq,
    transcript?.hasMore,
    transcript?.lastSeq,
    transcript?.loadingEarlier,
    transcript?.ready,
  ]);

  useEffect(() => {
    if (!searchHit) return;
    const timer = window.setTimeout(
      () => setSearchHit(null),
      SEARCH_HIGHLIGHT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [searchHit]);

  // In-conversation find (Ctrl+F) replaces the WebView2 native page find.
  useEffect(() => {
    if (!findOpen || !findQuery.trim()) {
      setFindQueryDeferred("");
      return;
    }
    const timer = window.setTimeout(
      () => setFindQueryDeferred(findQuery),
      CONVERSATION_FIND_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [findOpen, findQuery]);

  const findMatches = useMemo(
    () =>
      findOpen && findQueryDeferred.trim()
        ? buildConversationFindMatches(rows, findQueryDeferred, {
            caseSensitive: findCaseSensitive,
          })
        : [],
    [findOpen, findQueryDeferred, findCaseSensitive, rows],
  );
  const findMatchCount = findMatches.length;
  const activeFindMatch =
    findMatchCount > 0
      ? findMatches[Math.min(activeFindIndex, findMatchCount - 1)]
      : undefined;
  const findHighlight = useMemo<ConversationFindHighlightState | null>(() => {
    if (!findOpen || !findQueryDeferred.trim()) return null;
    return {
      query: findQueryDeferred.trim(),
      caseSensitive: findCaseSensitive,
      activeItemId: activeFindMatch?.itemId ?? null,
      activeField: activeFindMatch?.field ?? null,
      activeStart: activeFindMatch?.start ?? -1,
    };
  }, [
    activeFindMatch?.field,
    activeFindMatch?.itemId,
    activeFindMatch?.start,
    findCaseSensitive,
    findOpen,
    findQueryDeferred,
  ]);
  const findHitRows = useMemo(
    () => new Set(findMatches.map(({ rowIndex }) => rowIndex)),
    [findMatches],
  );
  const activeFindRow = activeFindMatch?.rowIndex;
  const visibleRangeKey = `${virtualizer.range?.startIndex ?? 0}:${
    virtualizer.range?.endIndex ?? 0
  }`;

  // A new effective query always restarts the cursor at the first hit.
  const changeFindQuery = useCallback((value: string) => {
    setFindQuery(value);
    setActiveFindIndex(0);
    findJumpRef.current = null;
  }, []);

  const toggleFindCaseSensitive = useCallback(() => {
    setFindCaseSensitive((previous) => !previous);
    setActiveFindIndex(0);
    findJumpRef.current = null;
  }, []);

  // Expand the owning group/step, leave auto-follow, then center the hit.
  useEffect(() => {
    if (!findOpen || !activeFindMatch) return;
    const row = rows[activeFindMatch.rowIndex];
    if (!row) return;
    if (row.grouped && activeTaskId) {
      const groupKey = `${activeTaskId}:${row.key}`;
      setExpandedGroups((previous) =>
        previous[groupKey] ? previous : { ...previous, [groupKey]: true },
      );
    }
    if (findJumpRef.current === activeFindMatch.key) return;
    findJumpRef.current = activeFindMatch.key;
    const item = row.items.find(
      (candidate) => candidate.id === activeFindMatch.itemId,
    );
    if (item?.kind === "tool" || item?.kind === "reasoning") {
      setToolFocus((previous) => ({
        id: activeFindMatch.itemId,
        request: (previous?.request ?? 0) + 1,
      }));
    }
    jumpToIndex(activeFindMatch.rowIndex, null, { align: "center" });
  }, [activeFindMatch, activeTaskId, findOpen, jumpToIndex, rows]);

  // Markdown surfaces cannot be marked from React without breaking
  // reconciliation, so paint them through the CSS Custom Highlight API.
  useEffect(() => {
    // Repaint when rows mount/unmount, stream, or the visible range shifts so
    // newly mounted Markdown is highlighted too.
    void rows.length;
    void transcript?.lastSeq;
    void visibleRangeKey;
    if (!findOpen || !findQueryDeferred.trim()) {
      clearFindDomHighlights();
      return;
    }
    const element = scrollRef.current;
    if (!element) return;
    applyFindDomHighlights(element, {
      query: findQueryDeferred.trim(),
      caseSensitive: findCaseSensitive,
      activeRowIndex: activeFindRow ?? null,
    });
  }, [
    activeFindRow,
    findCaseSensitive,
    findOpen,
    findQueryDeferred,
    rows.length,
    transcript?.lastSeq,
    visibleRangeKey,
  ]);

  useEffect(() => clearFindDomHighlights, []);

  const taskUnread = task?.unread ?? false;
  const taskUpdatedAt = task?.updatedAt ?? 0;
  const taskLastEventSeq = task?.lastEventSeq ?? 0;
  const isActivePrimaryConversation =
    !compact &&
    Boolean(activeTaskId) &&
    uiView === "main" &&
    selectedTaskId === activeTaskId;

  const markActiveTaskRead = useCallback(() => {
    if (!activeTaskId || !isActivePrimaryConversation) return;
    const latest = useTasksStore
      .getState()
      .tasks.find((item) => item.id === activeTaskId);
    if (!latest?.unread) return;
    const token = `${activeTaskId}:${latest.updatedAt}:${latest.lastEventSeq}`;
    if (markReadInFlightRef.current === token) return;
    markReadInFlightRef.current = token;
    void useTasksStore
      .getState()
      .update(activeTaskId, { unread: false })
      .catch(() => undefined)
      .finally(() => {
        if (markReadInFlightRef.current === token) {
          markReadInFlightRef.current = null;
        }
      });
  }, [activeTaskId, isActivePrimaryConversation]);

  // Auto-mark the currently viewed conversation as read when focused in the
  // foreground, or as soon as the user returns focus or interacts with it.
  useEffect(() => {
    void taskUpdatedAt;
    void taskLastEventSeq;
    if (!isActivePrimaryConversation || !taskUnread) return;

    const markIfForeground = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        markActiveTaskRead();
      }
    };
    markIfForeground();

    const markOnInteract = () => {
      if (document.visibilityState === "visible") {
        markActiveTaskRead();
      }
    };

    window.addEventListener("focus", markIfForeground);
    document.addEventListener("visibilitychange", markIfForeground);
    const root = viewRootRef.current;
    root?.addEventListener("wheel", markOnInteract, { passive: true });
    root?.addEventListener("pointerdown", markOnInteract, { passive: true });
    root?.addEventListener("touchstart", markOnInteract, { passive: true });
    root?.addEventListener("keydown", markOnInteract);

    return () => {
      window.removeEventListener("focus", markIfForeground);
      document.removeEventListener("visibilitychange", markIfForeground);
      root?.removeEventListener("wheel", markOnInteract);
      root?.removeEventListener("pointerdown", markOnInteract);
      root?.removeEventListener("touchstart", markOnInteract);
      root?.removeEventListener("keydown", markOnInteract);
    };
  }, [
    isActivePrimaryConversation,
    markActiveTaskRead,
    taskLastEventSeq,
    taskUnread,
    taskUpdatedAt,
  ]);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindQueryDeferred("");
    setActiveFindIndex(0);
    findJumpRef.current = null;
    clearFindDomHighlights();
  }, []);

  const openFindBar = useCallback(() => {
    const input = findInputRef.current;
    if (input) {
      input.focus();
      input.select();
      return;
    }
    setFindOpen(true);
  }, []);

  const stepFindMatch = useCallback(
    (delta: number) => {
      if (findMatchCount === 0) return;
      setActiveFindIndex((previous) => {
        const current = Math.min(previous, findMatchCount - 1);
        return (current + delta + findMatchCount) % findMatchCount;
      });
    },
    [findMatchCount],
  );

  // `Ctrl+F` / `Cmd+F` must never fall through to the WebView2 page find.
  useEffect(() => {
    if (compact) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const isFindShortcut =
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f";
      if (isFindShortcut) {
        // A modal dialog owns focus; leave its native find untouched.
        if (document.querySelector('[role="dialog"]')) return;
        event.preventDefault();
        openFindBar();
        return;
      }
      if (event.key === "Escape" && findOpen) {
        if (document.activeElement === findInputRef.current) return;
        event.preventDefault();
        closeFindBar();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeFindBar, compact, findOpen, openFindBar]);

  useEffect(() => {
    if (!findOpen) return;
    const input = findInputRef.current;
    input?.focus();
    input?.select();
  }, [findOpen]);

  function jumpToTool(itemId: string) {
    const index = rows.findIndex((row) =>
      row.items.some(({ id }) => id === itemId),
    );
    if (!task || index < 0) return;
    const row = rows[index];
    if (row.kind === "activityGroup") {
      setExpandedGroups((previous) => ({
        ...previous,
        [`${task.id}:${row.key}`]: true,
      }));
    }
    setToolFocus((previous) => ({
      id: itemId,
      request: (previous?.request ?? 0) + 1,
    }));
    jumpToIndex(index, null, { toolId: itemId });
  }

  if (!task) return null;

  const initialLoading =
    (!transcript || transcript.loading) && !(items?.length ?? 0);
  const empty = transcript?.ready && rows.length === 0;
  function onEditSent(next: Task) {
    if (!task) return;
    const store = useTasksStore.getState();
    if (task.id === next.id) {
      store.upsert(next, true);
      cancelRestoreFrame();
      restoreRef.current = null;
      followingRef.current = true;
      setFollowing(true);
      setJumpedTurn(null);
      void useTranscriptStore.getState().resetTask(next.id);
      void api.taskGet(next.id).then(
        (latest) => store.upsert(latest),
        () => undefined,
      );
      return;
    }
    store.upsert(next);
    const source = store.tasks.find(({ id }) => id === task.id);
    if (source && !source.archived) store.upsert({ ...source, archived: true });
    useUiStore.getState().selectTask(next.id);
  }

  return (
    <div
      ref={viewRootRef}
      className="conversation-view"
      data-task-id={task.id}
      data-density={conversationDensity}
      data-compact={compact || undefined}
      data-disconnected={task.status === "disconnected"}
    >
      {!compact && !isScratch && (
        <PlanArtifactBanner task={task} items={items} />
      )}
      {sshReconnect.visible && (
        <SshReconnectBar
          reconnecting={sshReconnect.reconnecting}
          onReconnect={() => void sshReconnect.reconnectNow()}
        />
      )}
      <div className="conversation-scroll-wrap">
        <div
          ref={scrollRef}
          className="conversation-scroll"
          onScroll={handleScroll}
          data-testid="conversation-scroll"
          data-selection-zone="conversation"
        >
          {(transcript?.hasMore || transcript?.loadingEarlier) &&
            (items?.length ?? 0) > 0 && (
              <LoadEarlierBar
                loading={Boolean(transcript?.loadingEarlier)}
                onLoadEarlier={requestLoadEarlier}
              />
            )}
          {initialLoading ? (
            <ConversationSkeleton
              label={tr("conversation.view.loadingHistory")}
            />
          ) : transcript?.error && !items?.length ? (
            <div className="conversation-load-error">
              <AlertCircle size={16} aria-hidden="true" />
              <span>
                {tr("conversation.view.loadFailed", {
                  error: transcript.error,
                })}
              </span>
              <Button
                onClick={() => useTranscriptStore.getState().retry(task.id)}
              >
                {tr("common.retry")}
              </Button>
            </div>
          ) : empty ? (
            <EmptyConversation task={task} />
          ) : (
            <div
              className="conversation-virtual"
              ref={virtualizer.containerRef}
            >
              <ConversationFindContext.Provider value={findHighlight}>
                <TooltipProvider>
                  {virtualRows.map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    if (!row) return null;
                    const seq =
                      searchHit?.taskId === task.id ? searchHit.seq : undefined;
                    const hitItem = row.items.some((item) =>
                      matchesSearchSeq(item, seq),
                    );
                    const hitGroup =
                      seq !== undefined && groupCoversSearchSeq(row, seq);
                    const groupKey = `${task.id}:${row.key}`;
                    const findHit = findHitRows.has(virtualRow.index);
                    const findActive =
                      activeFindRow === virtualRow.index && findHit;
                    return (
                      <div
                        key={virtualRow.key}
                        ref={virtualizer.measureElement}
                        data-index={virtualRow.index}
                        className="conversation-row"
                      >
                        <div
                          className="conversation-row-content"
                          data-search-hit={
                            (!row.grouped && hitItem) ||
                            (hitGroup && !hitItem) ||
                            undefined
                          }
                          data-find-hit={findHit || undefined}
                          data-find-active={findActive || undefined}
                        >
                          {row.kind === "activityGroup" ? (
                            <ActivityGroupRow
                              items={row.items}
                              task={task}
                              density={conversationDensity}
                              toolFocus={toolFocus}
                              searchHitSeq={seq}
                              expanded={Boolean(expandedGroups[groupKey])}
                              onToggle={() => toggleActivityGroup(groupKey)}
                              openFiles={openFiles}
                              openChanges={openChanges}
                              openExternal={openExternal}
                            />
                          ) : row.kind === "toolGroup" ? (
                            <GroupedToolRow
                              items={row.items as TranscriptToolItem[]}
                              expanded={Boolean(expandedGroups[groupKey])}
                              onToggle={() => toggleActivityGroup(groupKey)}
                              searchHitSeq={seq}
                              openFiles={openFiles}
                              openExternal={openExternal}
                            />
                          ) : (
                            <SingleItemRow
                              item={row.items[0]}
                              task={task}
                              showAgentActions={
                                row.items[0].kind === "agent" &&
                                finalAgentActionIds.has(row.items[0].id)
                              }
                              defaultExpanded={
                                conversationDensity === "detailed"
                              }
                              resetKey={conversationDensity}
                              focusRequest={
                                toolFocus?.id === row.items[0].id
                                  ? toolFocus.request
                                  : undefined
                              }
                              onEdit={setEditItem}
                              onResize={measureRows}
                              openFiles={openFiles}
                              openChanges={openChanges}
                              openExternal={openExternal}
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </TooltipProvider>
              </ConversationFindContext.Provider>
            </div>
          )}
        </div>
        <ConversationScrollbar
          scrollRef={scrollRef}
          contentHeight={virtualizer.getTotalSize?.() ?? rows.length}
          resetKey={task.id}
          syncRef={scrollbarSyncRef}
          onUserScroll={handleScrollbarScroll}
        />
        {!compact && findOpen && (
          <ConversationFindBar
            query={findQuery}
            caseSensitive={findCaseSensitive}
            matchCount={findMatchCount}
            activeIndex={activeFindIndex}
            inputRef={findInputRef}
            onQueryChange={changeFindQuery}
            onToggleCaseSensitive={toggleFindCaseSensitive}
            onNext={() => stepFindMatch(1)}
            onPrevious={() => stepFindMatch(-1)}
            onClose={closeFindBar}
          />
        )}
        {!compact && findOpen && transcript?.hasMore && (
          <div
            className="conversation-find-history-hint"
            role="status"
            data-testid="find-history-hint"
          >
            <span>{tr("conversation.historyPaging.findLimitedHint")}</span>
            <button
              type="button"
              disabled={Boolean(transcript.loadingEarlier)}
              onClick={() => {
                void useTranscriptStore.getState().loadAllEarlier(task.id);
              }}
            >
              {transcript.loadingEarlier
                ? tr("conversation.historyPaging.loadingEarlier")
                : tr("conversation.historyPaging.loadAll")}
            </button>
          </div>
        )}
      </div>
      {!compact && (
        <TurnTimelineRail
          key={task.id}
          turns={turns}
          activeTurnNumber={activeTurn?.turnNumber}
          onJump={jumpToRow}
        />
      )}
      {compact && task.status === "disconnected" && (
        <div className="conversation-session-banner" role="status">
          {tr("composer.task.hibernated")}
        </div>
      )}
      <div className="conversation-bottom-tools">
        {items && <BackgroundTasks items={items} onJump={jumpToTool} />}
        {!following && (
          <button
            type="button"
            className="conversation-scroll-bottom"
            aria-label={
              unseen > 0
                ? tr("conversation.view.scrollToBottomUnseenAria", {
                    count: unseen,
                  })
                : tr("conversation.view.scrollToBottom")
            }
            onClick={scrollToBottom}
          >
            <ArrowDown size={14} aria-hidden="true" />
            {unseen > 0
              ? tr("conversation.view.unseenItems", {
                  count: unseen > 99 ? "99+" : unseen,
                })
              : tr("conversation.view.scrollToBottom")}
          </button>
        )}
      </div>
      {editItem && (
        <EditMessageDialog
          key={editItem.id}
          item={editItem}
          task={task}
          close={() => setEditItem(null)}
          onSent={onEditSent}
        />
      )}
    </div>
  );
}

export type { PendingPermissionItem };
