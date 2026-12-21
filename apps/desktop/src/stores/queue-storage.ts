import type { TaskId } from "@braid/protocol-ts";
import { hasPrompt, type PromptDraft } from "../features/composer/prompt";

const PREFIX = "braid-prompt-queue-v1:";

/**
 * Maximum UTF-8 byte size for a single persisted queue record.
 * Oversized items (typically large base64 screenshots) stay intact in memory
 * with `memoryOnly: true` so they never starve drafts, settings, or other tasks.
 */
export const MAX_PERSISTED_ITEM_BYTES = 1_048_576;

const utf8Encoder = new TextEncoder();

export interface QueuedPrompt {
  id: string;
  order: number;
  createdAt: number;
  draft: PromptDraft;
  memoryOnly?: boolean;
}

export interface TaskQueue {
  items: readonly QueuedPrompt[];
  editingId?: string;
  sendingId?: string;
  error?: string;
  paused?: "restored" | "unconfirmed" | "interrupted";
}

type Queues = Partial<Record<TaskId, TaskQueue>>;

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function remove(id: string) {
  try {
    localStorage.removeItem(PREFIX + id);
  } catch {
    // A WebView can deny storage entirely. Recovered records always require confirmation.
  }
}

function save(
  taskId: TaskId,
  { id, order, createdAt, draft }: QueuedPrompt,
  inFlight: boolean,
) {
  try {
    // Equal-width marker so starting a send doesn't require extra quota.
    const serialized = JSON.stringify({
      taskId,
      order,
      createdAt,
      draft,
      sending: Number(inFlight),
    });
    if (
      serialized.length > MAX_PERSISTED_ITEM_BYTES ||
      utf8ByteLength(serialized) > MAX_PERSISTED_ITEM_BYTES
    ) {
      // Never resurrect an older copy if an edit adds an oversized attachment.
      remove(id);
      return false;
    }
    localStorage.setItem(PREFIX + id, serialized);
    return true;
  } catch {
    // Never resurrect an older edit if the replacement exceeds the quota.
    remove(id);
    return false;
  }
}

/** Isolate messages so an oversized image can't evict other tasks or the rest of its queue. */
export function syncQueue(
  taskId: TaskId,
  before?: TaskQueue,
  after?: TaskQueue,
): TaskQueue | undefined {
  const previous = new Map(before?.items.map((item) => [item.id, item]));
  const items = after?.items.map((item) => {
    const old = previous.get(item.id);
    previous.delete(item.id);
    const sending = (queue?: TaskQueue) =>
      queue?.sendingId === item.id ||
      (queue?.paused === "unconfirmed" && queue.items[0]?.id === item.id);
    if (old === item && !item.memoryOnly && sending(before) === sending(after))
      return item;
    const saved = save(taskId, item, sending(after));
    if (saved) {
      if (!item.memoryOnly) return item;
      const { memoryOnly: _, ...persisted } = item;
      return persisted;
    }
    return item.memoryOnly ? item : { ...item, memoryOnly: true };
  });
  for (const id of previous.keys()) remove(id);
  return items?.length ? { ...after, items } : undefined;
}

function sanitizeDraft(draft: unknown): PromptDraft | null {
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return null;
  const candidate = draft as Record<string, unknown>;
  if (typeof candidate.text !== "string" || !Array.isArray(candidate.images))
    return null;

  const images: PromptDraft["images"][number][] = [];
  for (const entry of candidate.images) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return null;
    const image = entry as Record<string, unknown>;
    if (
      typeof image.id !== "string" ||
      !image.id ||
      typeof image.name !== "string" ||
      !image.name ||
      typeof image.mimeType !== "string" ||
      !image.mimeType.startsWith("image/") ||
      typeof image.dataBase64 !== "string" ||
      !image.dataBase64
    )
      return null;
    images.push({
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      dataBase64: image.dataBase64,
    });
  }

  let files: NonNullable<PromptDraft["files"]>[number][] | undefined;
  if (candidate.files !== undefined) {
    if (!Array.isArray(candidate.files)) return null;
    files = [];
    for (const entry of candidate.files) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        return null;
      const file = entry as Record<string, unknown>;
      if (
        typeof file.id !== "string" ||
        !file.id ||
        typeof file.name !== "string" ||
        !file.name ||
        typeof file.path !== "string" ||
        !file.path
      )
        return null;
      const sanitizedFile: NonNullable<PromptDraft["files"]>[number] = {
        id: file.id,
        name: file.name,
        path: file.path,
      };
      if (file.source === "local" || file.source === "workspace") {
        sanitizedFile.source = file.source;
      }
      if (typeof file.localPath === "string" && file.localPath) {
        sanitizedFile.localPath = file.localPath;
      }
      if (typeof file.uploadedHostId === "string" && file.uploadedHostId) {
        sanitizedFile.uploadedHostId = file.uploadedHostId;
      }
      if (
        typeof file.uploadedRemotePath === "string" &&
        file.uploadedRemotePath
      ) {
        sanitizedFile.uploadedRemotePath = file.uploadedRemotePath;
      }
      files.push(sanitizedFile);
    }
  }

  const sanitized: PromptDraft =
    files !== undefined
      ? { text: candidate.text, images, files }
      : { text: candidate.text, images };
  return hasPrompt(sanitized) ? sanitized : null;
}

/** Load snapshot data only. A previous IPC call may have succeeded without a receipt. */
export function restoreQueues(): Queues {
  const queues: Queues = Object.create(null);
  try {
    // Snapshot keys first so removing corrupt entries never shifts indices mid-scan.
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; ++index) {
      const key = localStorage.key(index);
      if (key?.startsWith(PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      const id = key.slice(PREFIX.length);
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      if (!id || !raw) {
        remove(id);
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          remove(id);
          continue;
        }
        const record = parsed as Record<string, unknown>;
        const { taskId, order, createdAt, draft, sending } = record;
        const validCreatedAt =
          createdAt === undefined
            ? 0
            : typeof createdAt === "number" &&
                Number.isSafeInteger(createdAt) &&
                createdAt >= 0
              ? createdAt
              : null;
        const cleanDraft = sanitizeDraft(draft);
        if (
          typeof taskId !== "string" ||
          !taskId ||
          typeof order !== "number" ||
          !Number.isSafeInteger(order) ||
          order < 0 ||
          validCreatedAt === null ||
          !cleanDraft
        ) {
          remove(id);
          continue;
        }
        const queue = queues[taskId];
        const maybeSent =
          sending !== 0 && sending !== false && sending !== undefined;
        queues[taskId] = {
          items: [
            ...(queue?.items ?? []),
            { id, order, createdAt: validCreatedAt, draft: cleanDraft },
          ],
          paused: maybeSent ? "unconfirmed" : (queue?.paused ?? "restored"),
        };
      } catch {
        remove(id);
      }
    }
  } catch {
    // Storage unavailable. Enqueuing still works in memory.
  }
  for (const queue of Object.values(queues)) {
    if (queue) {
      queue.items = [...queue.items].sort(
        (a, b) => a.order - b.order || a.id.localeCompare(b.id),
      );
    }
  }
  return queues;
}
