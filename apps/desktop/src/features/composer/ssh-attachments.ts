import type { ProviderId, Workspace, WorkspaceId } from "@braid/protocol-ts";
import { t } from "../../i18n";
import { api } from "../../lib/ipc";
import { parseRemoteProviderId } from "../settings/provider-meta";
import { type FileAttachment, type PromptDraft, promptError } from "./prompt";

export interface PrepareSshDraftOptions {
  /** Called immediately after each newly uploaded file so callers can persist partial progress for retries. */
  onProgress?: (updatedDraft: PromptDraft) => void;
  /** Optional uploader override (defaults to `api.sshUploadAttachment`). */
  upload?: (sshHostId: string, localPath: string) => Promise<string>;
}

/**
 * Resolves the target SSH host ID for a task or composer session.
 * Prefers the workspace's bound `sshHostId`, falling back to `parseRemoteProviderId`
 * so SSH project-free scratch sessions are also recognized.
 */
export function resolveTaskSshHostId(
  workspaceId: WorkspaceId | null | undefined,
  providerId: ProviderId | null | undefined,
  workspaces: readonly Pick<Workspace, "id" | "sshHostId">[],
): string | null {
  if (workspaceId) {
    const workspace = workspaces.find((item) => item.id === workspaceId);
    const hostId = workspace?.sshHostId?.trim();
    if (hostId) return hostId;
  }
  if (providerId) {
    const remote = parseRemoteProviderId(providerId);
    if (remote?.hostId) return remote.hostId;
  }
  return null;
}

/** Returns whether `draft` contains any `source === "local"` file not yet uploaded to `sshHostId`. */
export function hasPendingSshLocalAttachments(
  draft: PromptDraft,
  sshHostId: string | null | undefined,
): boolean {
  if (!sshHostId || !draft.files?.length) return false;
  return draft.files.some(
    (file) =>
      file.source === "local" &&
      !(file.uploadedHostId === sshHostId && Boolean(file.uploadedRemotePath)),
  );
}

/**
 * Merges cached remote upload metadata from `prepared` into `current` by attachment ID
 * without overwriting user edits to text, images, or other attachments.
 */
export function mergeUploadedFileCache(
  current: PromptDraft,
  prepared: PromptDraft,
): PromptDraft {
  if (!current.files?.length || !prepared.files?.length) return current;
  const cachedById = new Map<string, FileAttachment>();
  for (const file of prepared.files) {
    if (file.uploadedHostId && file.uploadedRemotePath) {
      cachedById.set(file.id, file);
    }
  }
  if (cachedById.size === 0) return current;
  let changed = false;
  const files = current.files.map((file) => {
    const cached = cachedById.get(file.id);
    if (!cached) return file;
    if (
      file.path === cached.path &&
      file.uploadedHostId === cached.uploadedHostId &&
      file.uploadedRemotePath === cached.uploadedRemotePath &&
      file.localPath === cached.localPath
    ) {
      return file;
    }
    changed = true;
    return {
      ...file,
      path: cached.path,
      localPath: cached.localPath,
      uploadedHostId: cached.uploadedHostId,
      uploadedRemotePath: cached.uploadedRemotePath,
    };
  });
  return changed ? { ...current, files } : current;
}

/**
 * Applies any synchronous path rewrites that require no remote upload:
 * - For SSH hosts: applies already-cached `uploadedRemotePath` when present
 * - For local sessions: restores original `localPath` if a draft was partially uploaded before switching back
 */
export function resolveDraftPathsSync(
  draft: PromptDraft,
  sshHostId: string | null | undefined,
): PromptDraft {
  if (!draft.files?.length) return draft;
  let changed = false;
  const files = draft.files.map((file) => {
    if (file.source !== "local") return file;
    if (!sshHostId) {
      if (file.localPath && file.path !== file.localPath) {
        changed = true;
        return { ...file, path: file.localPath };
      }
      return file;
    }
    if (
      file.uploadedHostId === sshHostId &&
      file.uploadedRemotePath &&
      file.path !== file.uploadedRemotePath
    ) {
      changed = true;
      return { ...file, path: file.uploadedRemotePath };
    }
    return file;
  });
  return changed ? { ...draft, files } : draft;
}

/**
 * Streams `source === "local"` attachments in `draft` to `sshHostId` (skipping `@`
 * workspace references and files already cached for the same `sshHostId`) and rewrites
 * their `path` to the returned canonical remote POSIX path.
 *
 * When `sshHostId` is absent, restores original `localPath` if a draft was previously
 * partially uploaded for a remote host before switching back to a local target.
 */
export async function prepareDraftForSshHost(
  draft: PromptDraft,
  sshHostId: string | null | undefined,
  options?: PrepareSshDraftOptions,
): Promise<PromptDraft> {
  const synced = resolveDraftPathsSync(draft, sshHostId);
  if (!sshHostId || !synced.files?.length) return synced;

  const upload =
    options?.upload ??
    ((hostId: string, localPath: string) =>
      api.sshUploadAttachment(hostId, localPath));

  const nextFiles = [...synced.files];
  const uploadedInBatch = new Map<string, string>();
  let changed = synced !== draft;

  for (let i = 0; i < nextFiles.length; i += 1) {
    const file = nextFiles[i];
    if (file.source !== "local") continue;

    if (file.uploadedHostId === sshHostId && file.uploadedRemotePath) {
      continue;
    }

    const sourceLocalPath = file.localPath ?? file.path;
    let remotePath = uploadedInBatch.get(sourceLocalPath);
    if (!remotePath) {
      try {
        remotePath = await upload(sshHostId, sourceLocalPath);
      } catch (failure) {
        throw new Error(
          t("composer.sshUpload.failed", {
            name: file.name,
            error: promptError(failure),
          }),
        );
      }
      uploadedInBatch.set(sourceLocalPath, remotePath);
    }

    nextFiles[i] = {
      ...file,
      path: remotePath,
      localPath: sourceLocalPath,
      uploadedHostId: sshHostId,
      uploadedRemotePath: remotePath,
    };
    changed = true;
    options?.onProgress?.({ ...synced, files: [...nextFiles] });
  }

  return changed ? { ...synced, files: nextFiles } : draft;
}
