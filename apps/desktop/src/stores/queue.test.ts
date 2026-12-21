import type { Task, Workspace } from "@braid/protocol-ts";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PromptDraft } from "../features/composer/prompt";
import { api } from "../lib/ipc";
import { useDraftsStore } from "./drafts";
import { useQueueStore } from "./queue";
import { useTasksStore } from "./tasks";
import { SCRATCH_WORKSPACE_ID, useWorkspacesStore } from "./workspaces";

const sshWorkspace: Workspace = {
  id: "ws-ssh",
  name: "ssh-app",
  path: "/home/alice/ssh-app",
  isGit: true,
  defaultProvider: "ssh:dev:codex",
  sshHostId: "dev",
  pinned: false,
  archived: false,
  createdAt: 1,
};

const localWorkspace: Workspace = {
  id: "ws-local",
  name: "local-app",
  path: "D:/code/local-app",
  isGit: true,
  defaultProvider: "codex",
  sshHostId: null,
  pinned: false,
  archived: false,
  createdAt: 1,
};

function makeTask(overrides: Partial<Task>): Task {
  return {
    id: "task-1",
    workspaceId: sshWorkspace.id,
    title: "Test Task",
    provider: "ssh:dev:codex",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: sshWorkspace.path,
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastEventSeq: 1,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useQueueStore.setState({ queues: {}, direct: {} });
  useDraftsStore.setState({ drafts: {} });
  useDraftsStore.persist.clearStorage();
  useTasksStore.setState({ tasks: [], ready: false });
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
});

describe("useQueueStore SSH attachment upload", () => {
  test("sendDirect uploads source=local files for SSH project task and skips workspace @ files", async () => {
    const task = makeTask({ id: "task-ssh-direct" });
    useWorkspacesStore.setState({ workspaces: [sshWorkspace] });
    useTasksStore.setState({ tasks: [task], ready: true });

    const uploadSpy = vi
      .spyOn(api, "sshUploadAttachment")
      .mockResolvedValue(
        "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/需求.md",
      );
    const promptSpy = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn-1");

    const draft: PromptDraft = {
      text: "请阅读附件",
      images: [],
      files: [
        {
          id: "f-local",
          path: "C:/Users/alice/需求.md",
          name: "需求.md",
          source: "local",
        },
        {
          id: "f-ws",
          path: "src/index.ts",
          name: "index.ts",
          source: "workspace",
        },
      ],
    };

    const accepted = await useQueueStore.getState().sendDirect(task.id, draft);
    expect(accepted).toBe(true);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith("dev", "C:/Users/alice/需求.md");
    expect(promptSpy).toHaveBeenCalledWith(task.id, [
      { text: { text: "请阅读附件" } },
      {
        fileRef: {
          path: "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/需求.md",
          range: null,
        },
      },
      { fileRef: { path: "src/index.ts", range: null } },
    ]);
  });

  test("sendDirect caches partial uploads back into draft on failure so retry never re-uploads", async () => {
    const task = makeTask({ id: "task-ssh-direct-retry" });
    useWorkspacesStore.setState({ workspaces: [sshWorkspace] });
    useTasksStore.setState({ tasks: [task], ready: true });

    let failSecond = true;
    const uploadSpy = vi
      .spyOn(api, "sshUploadAttachment")
      .mockImplementation(async (_hostId, localPath) => {
        if (localPath.endsWith("b.md") && failSecond) {
          throw new Error("network timeout");
        }
        return `/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/${localPath.split("/").at(-1)}`;
      });
    const promptSpy = vi.spyOn(api, "taskPrompt").mockResolvedValue("turn-2");

    const initialDraft: PromptDraft = {
      text: "分析两个文件",
      images: [],
      files: [
        { id: "f1", path: "C:/a.md", name: "a.md", source: "local" },
        { id: "f2", path: "C:/b.md", name: "b.md", source: "local" },
      ],
    };
    useDraftsStore.getState().update(task.id, () => initialDraft);

    await expect(
      useQueueStore.getState().sendDirect(task.id, initialDraft),
    ).rejects.toThrow("network timeout");
    expect(promptSpy).not.toHaveBeenCalled();

    const cachedDraft = useDraftsStore.getState().drafts[task.id];
    expect(cachedDraft?.files?.[0].uploadedHostId).toBe("dev");
    expect(cachedDraft?.files?.[1].uploadedHostId).toBeUndefined();

    failSecond = false;
    const ok = await useQueueStore
      .getState()
      .sendDirect(task.id, cachedDraft ?? initialDraft);
    expect(ok).toBe(true);
    expect(uploadSpy).toHaveBeenCalledTimes(3);
    expect(uploadSpy).toHaveBeenLastCalledWith("dev", "C:/b.md");
    expect(promptSpy).toHaveBeenCalledTimes(1);
  });

  test("queued dispatch uploads for SSH scratch session and caches uploaded files across queue retries", async () => {
    const scratchTask = makeTask({
      id: "task-ssh-scratch-queue",
      workspaceId: SCRATCH_WORKSPACE_ID,
      provider: "ssh:dev:agy",
      cwd: "/home/alice/.braid/scratch",
      status: "running",
    });
    useWorkspacesStore.setState({ workspaces: [] });
    useTasksStore.setState({ tasks: [scratchTask], ready: true });

    const uploadSpy = vi
      .spyOn(api, "sshUploadAttachment")
      .mockResolvedValue(
        "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/report.sql",
      );
    let failPromptOnce = true;
    const promptSpy = vi
      .spyOn(api, "taskPrompt")
      .mockImplementation(async () => {
        if (failPromptOnce) {
          failPromptOnce = false;
          throw { code: "internal", message: "transient rpc failure" };
        }
        return "turn-retry-ok";
      });

    const queued = useQueueStore.getState().enqueue(scratchTask.id, {
      text: "排查 SQL",
      images: [],
      files: [
        {
          id: "sql-1",
          path: "D:/queries/report.sql",
          name: "report.sql",
          source: "local",
        },
      ],
    });
    expect(queued).toBe(true);
    expect(uploadSpy).not.toHaveBeenCalled();

    // Task finishes current turn -> becomes idle and dispatches queued item
    useTasksStore
      .getState()
      .upsert({ ...scratchTask, status: "idle", lastEventSeq: 2 });

    await waitFor(() => {
      expect(useQueueStore.getState().queues[scratchTask.id]?.error).toBe(
        "transient rpc failure",
      );
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith("dev", "D:/queries/report.sql");
    expect(promptSpy).toHaveBeenCalledTimes(1);
    // Remote path cached in the queued item before retry
    const failedItem =
      useQueueStore.getState().queues[scratchTask.id]?.items[0];
    expect(failedItem?.draft.files?.[0]).toMatchObject({
      path: "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/report.sql",
      uploadedHostId: "dev",
      uploadedRemotePath:
        "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/report.sql",
    });

    // Retry sending queued item -> zero duplicate sshUploadAttachment calls
    useQueueStore.getState().retry(scratchTask.id);
    await waitFor(() => {
      expect(useQueueStore.getState().queues[scratchTask.id]).toBeUndefined();
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(promptSpy).toHaveBeenCalledTimes(2);
    expect(promptSpy).toHaveBeenLastCalledWith(scratchTask.id, [
      { text: { text: "排查 SQL" } },
      {
        fileRef: {
          path: "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/report.sql",
          range: null,
        },
      },
    ]);
  });

  test("local project tasks never trigger sshUploadAttachment in sendDirect or queue dispatch", async () => {
    const localTask = makeTask({
      id: "task-local",
      workspaceId: localWorkspace.id,
      provider: "codex",
      cwd: localWorkspace.path,
      status: "idle",
    });
    useWorkspacesStore.setState({ workspaces: [localWorkspace] });
    useTasksStore.setState({ tasks: [localTask], ready: true });

    const uploadSpy = vi.spyOn(api, "sshUploadAttachment");
    const promptSpy = vi
      .spyOn(api, "taskPrompt")
      .mockResolvedValue("turn-local");

    const ok = await useQueueStore.getState().sendDirect(localTask.id, {
      text: "读取本地文档",
      images: [],
      files: [
        {
          id: "loc-1",
          path: "D:/notes/spec.md",
          name: "spec.md",
          source: "local",
        },
      ],
    });
    expect(ok).toBe(true);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(promptSpy).toHaveBeenCalledWith(localTask.id, [
      { text: { text: "读取本地文档" } },
      { fileRef: { path: "D:/notes/spec.md", range: null } },
    ]);
  });
});
