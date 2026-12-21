import type {
  ProviderInfo,
  SshHostConfig,
  Workspace,
} from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { readNativeAttachment } from "./attachments";
import { NewTaskView } from "./NewTaskView";
import { clearProviderModelsCache } from "./options";
import { PromptEditor } from "./PromptEditor";
import { buildPrompt, emptyDraft, type PromptDraft } from "./prompt";
import {
  hasPendingSshLocalAttachments,
  mergeUploadedFileCache,
  prepareDraftForSshHost,
  resolveTaskSshHostId,
} from "./ssh-attachments";

const sshWorkspace: Workspace = {
  id: "ws-ssh-1",
  name: "remote-repo",
  path: "/home/alice/repo",
  isGit: true,
  defaultProvider: "ssh:dev:codex",
  sshHostId: "dev",
  pinned: false,
  archived: false,
  createdAt: 1,
};

const localWorkspace: Workspace = {
  id: "ws-local-1",
  name: "local-repo",
  path: "D:/work/local-repo",
  isGit: true,
  defaultProvider: "codex",
  sshHostId: null,
  pinned: false,
  archived: false,
  createdAt: 1,
};

const sshHost: SshHostConfig = {
  id: "dev",
  name: "Dev Ubuntu",
  host: "dev.example",
  port: 22,
  user: "alice",
  identityFile: null,
  extraSshArgs: [],
  defaultRemoteRoot: "/home/alice",
  agyCommand: null,
  codexCommand: null,
  claudeCommand: null,
  opencodeCommand: null,
  piCommand: null,
  enabled: true,
};

const sshCodexProvider: ProviderInfo = {
  id: "ssh:dev:codex",
  displayName: "Codex (Dev Ubuntu)",
  status: "ready",
  version: "0.1.0",
  executable: "codex",
  capabilities: {
    loadSession: true,
    setModel: true,
    setMode: true,
    images: true,
    slashCommands: true,
    plan: true,
    usage: false,
  },
  statusDetail: null,
};

const localCodexProvider: ProviderInfo = {
  id: "codex",
  displayName: "Codex",
  status: "ready",
  version: "0.1.0",
  executable: "codex",
  capabilities: {
    loadSession: true,
    setModel: true,
    setMode: true,
    images: true,
    slashCommands: true,
    plan: true,
    usage: false,
  },
  statusDetail: null,
};

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  clearProviderModelsCache();
  await useSettingsStore.getState().save({ locale: "zh-CN" });
  useDraftsStore.setState({ drafts: {} });
  useDraftsStore.persist.clearStorage();
  useTasksStore.setState({ tasks: [] });
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
  useProvidersStore.setState({ providers: [] });
  useSshHostsStore.setState({ hosts: [] });
});

describe("resolveTaskSshHostId", () => {
  test("resolves remote workspace hostId, SSH scratch provider hostId, and returns null for local sessions", () => {
    const workspaces = [sshWorkspace, localWorkspace];

    expect(
      resolveTaskSshHostId(sshWorkspace.id, "ssh:dev:codex", workspaces),
    ).toBe("dev");
    expect(resolveTaskSshHostId(sshWorkspace.id, null, workspaces)).toBe("dev");
    expect(
      resolveTaskSshHostId(SCRATCH_WORKSPACE_ID, "ssh:dev:claude", workspaces),
    ).toBe("dev");
    expect(resolveTaskSshHostId("", "ssh:dev:acp:hermes", workspaces)).toBe(
      "dev",
    );
    expect(resolveTaskSshHostId(null, "ssh:dev:pi", workspaces)).toBe("dev");

    expect(
      resolveTaskSshHostId(localWorkspace.id, "codex", workspaces),
    ).toBeNull();
    expect(
      resolveTaskSshHostId(SCRATCH_WORKSPACE_ID, "agy", workspaces),
    ).toBeNull();
    expect(resolveTaskSshHostId(null, "acp:hermes", workspaces)).toBeNull();
  });
});

describe("prepareDraftForSshHost", () => {
  test("uploads only source=local files, skips workspace @ references, and rewrites FileRef.path", async () => {
    const upload = vi.fn(
      async (hostId: string, localPath: string) =>
        `/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/${hostId}-${localPath.split("/").at(-1)}`,
    );

    const draft: PromptDraft = {
      text: "请对比这两份资料",
      images: [],
      files: [
        {
          id: "f-local",
          path: "C:/Users/alice/需求 规格.md",
          name: "需求 规格.md",
          source: "local",
        },
        {
          id: "f-ws",
          path: "src/main.rs",
          name: "main.rs",
          source: "workspace",
        },
        {
          id: "f-legacy",
          path: "docs/README.md",
          name: "README.md",
        },
      ],
    };

    expect(hasPendingSshLocalAttachments(draft, "dev")).toBe(true);
    const prepared = await prepareDraftForSshHost(draft, "dev", { upload });

    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith("dev", "C:/Users/alice/需求 规格.md");
    expect(hasPendingSshLocalAttachments(prepared, "dev")).toBe(false);

    expect(prepared.files?.[0]).toMatchObject({
      id: "f-local",
      name: "需求 规格.md",
      path: "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/dev-需求 规格.md",
      localPath: "C:/Users/alice/需求 规格.md",
      uploadedHostId: "dev",
      uploadedRemotePath:
        "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/dev-需求 规格.md",
    });
    expect(prepared.files?.[1]).toEqual(draft.files?.[1]);
    expect(prepared.files?.[2]).toEqual(draft.files?.[2]);

    const blocks = buildPrompt(prepared);
    expect(blocks).toEqual([
      { text: { text: "请对比这两份资料" } },
      {
        fileRef: {
          path: "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/dev-需求 规格.md",
          range: null,
        },
      },
      { fileRef: { path: "src/main.rs", range: null } },
      { fileRef: { path: "docs/README.md", range: null } },
    ]);
  });

  test("caches uploaded files across retries, preserves partial progress on failure, and supports switching hosts/local", async () => {
    let failSecond = true;
    const upload = vi.fn(async (hostId: string, localPath: string) => {
      if (localPath.endsWith("b.pdf") && failSecond) {
        throw new Error("SSH 连接失败");
      }
      return `/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/${hostId}-${localPath.split("/").at(-1)}`;
    });

    const initial: PromptDraft = {
      text: "检查两份文档",
      images: [],
      files: [
        { id: "f1", path: "D:/docs/a.md", name: "a.md", source: "local" },
        { id: "f2", path: "D:/docs/b.pdf", name: "b.pdf", source: "local" },
      ],
    };

    let progressDraft = initial;
    await expect(
      prepareDraftForSshHost(initial, "dev", {
        upload,
        onProgress: (updated) => {
          progressDraft = updated;
        },
      }),
    ).rejects.toThrow("无法上传附件「b.pdf」到远程主机：SSH 连接失败");

    expect(upload).toHaveBeenCalledTimes(2);
    // f1 was cached via onProgress before f2 failed
    const mergedDraft = mergeUploadedFileCache(initial, progressDraft);
    expect(mergedDraft.files?.[0].uploadedHostId).toBe("dev");
    expect(mergedDraft.files?.[1].uploadedHostId).toBeUndefined();

    // Retrying on the same host only uploads f2, never re-uploading f1
    failSecond = false;
    const retried = await prepareDraftForSshHost(mergedDraft, "dev", {
      upload,
    });
    expect(upload).toHaveBeenCalledTimes(3);
    expect(upload).toHaveBeenLastCalledWith("dev", "D:/docs/b.pdf");
    expect(retried.files?.[0].path).toBe(
      "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/dev-a.md",
    );
    expect(retried.files?.[1].path).toBe(
      "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/dev-b.pdf",
    );

    // Switching to another SSH host re-uploads using preserved original localPath
    const switchedHost = await prepareDraftForSshHost(retried, "staging", {
      upload,
    });
    expect(upload).toHaveBeenCalledTimes(5);
    expect(upload).toHaveBeenCalledWith("staging", "D:/docs/a.md");
    expect(upload).toHaveBeenCalledWith("staging", "D:/docs/b.pdf");
    expect(switchedHost.files?.[0].uploadedHostId).toBe("staging");

    // Switching back to a local session restores original local paths without calling upload
    const restoredLocal = await prepareDraftForSshHost(switchedHost, null, {
      upload,
    });
    expect(upload).toHaveBeenCalledTimes(5);
    expect(restoredLocal.files?.[0].path).toBe("D:/docs/a.md");
    expect(restoredLocal.files?.[1].path).toBe("D:/docs/b.pdf");
  });

  test("does not upload for local sessions (sshHostId=null)", async () => {
    const upload = vi.fn();
    const draft: PromptDraft = {
      text: "hello",
      images: [],
      files: [
        { id: "f1", path: "D:/docs/spec.md", name: "spec.md", source: "local" },
      ],
    };
    const result = await prepareDraftForSshHost(draft, null, { upload });
    expect(upload).not.toHaveBeenCalled();
    expect(result).toBe(draft);
  });
});

function PromptEditorHarness({
  draftKey,
  workspaceId,
  cwd,
}: {
  draftKey: string;
  workspaceId: string;
  cwd: string;
}) {
  const draft = useDraftsStore((s) => s.drafts[draftKey] ?? emptyDraft);
  return createElement(
    TooltipProvider,
    null,
    createElement(PromptEditor, {
      draft,
      update: (change) => useDraftsStore.getState().update(draftKey, change),
      workspaceId,
      cwd,
      imageSupport: true,
      kind: "task",
      label: "任务输入",
      submitLabel: "发送",
      onSubmit: vi.fn(),
    }),
  );
}

describe("PromptEditor attachment source tagging", () => {
  test("readNativeAttachment tags non-image files with source=local", async () => {
    const result = await readNativeAttachment(
      String.raw`C:\Users\alice\文档\spec.pdf`,
      true,
    );
    expect(result.file).toMatchObject({
      path: "C:/Users/alice/文档/spec.pdf",
      name: "spec.pdf",
      source: "local",
    });
  });

  test("tags picked local files as source=local (keeping absolute path on SSH workspace) and @ completions as source=workspace", async () => {
    useWorkspacesStore.setState({
      workspaces: [sshWorkspace],
      activeWorkspaceId: sshWorkspace.id,
    });
    vi.spyOn(api, "workspaceSearchFiles").mockResolvedValue([
      "src/app.ts",
      "README.md",
    ]);
    const promptSpy = vi
      .spyOn(window, "prompt")
      .mockReturnValue("/home/alice/repo/local-only-doc.md");

    render(
      createElement(PromptEditorHarness, {
        draftKey: "test-editor",
        workspaceId: sshWorkspace.id,
        cwd: sshWorkspace.path,
      }),
    );

    // 1. Add local file via "+ -> 添加文件附件"
    const attachBtn = screen.getByRole("button", {
      name: "添加附件或引用文件",
    });
    fireEvent.keyDown(attachBtn, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "添加文件附件" }),
    );

    await waitFor(() => {
      expect(
        useDraftsStore.getState().drafts["test-editor"]?.files?.length,
      ).toBe(1);
    });
    // Must stay absolute local path (not stripped by remote workspace.path) and carry source="local"
    expect(
      useDraftsStore.getState().drafts["test-editor"]?.files?.[0],
    ).toMatchObject({
      path: "/home/alice/repo/local-only-doc.md",
      name: "local-only-doc.md",
      source: "local",
    });

    // 2. Reference workspace file via "@" completion
    const textarea = screen.getByRole("textbox", { name: "任务输入" });
    fireEvent.focus(textarea);
    fireEvent.change(textarea, {
      target: { value: "@app", selectionStart: 4, selectionEnd: 4 },
    });
    const option = await screen.findByRole("option", { name: /app\.ts/ });
    fireEvent.click(option);

    await waitFor(() => {
      expect(
        useDraftsStore.getState().drafts["test-editor"]?.files?.length,
      ).toBe(2);
    });
    expect(
      useDraftsStore.getState().drafts["test-editor"]?.files?.[1],
    ).toMatchObject({
      path: "src/app.ts",
      name: "app.ts",
      source: "workspace",
    });

    promptSpy.mockRestore();
  });

  test("mock sshUploadAttachment returns controlled /home/mock/.braid/attachments/mock/<basename> path", async () => {
    const savedHost = await api.sshHostSave(sshHost);
    try {
      const remotePath = await api.sshUploadAttachment(
        savedHost.id,
        String.raw`C:\Users\alice\测试 报告.pdf`,
      );
      expect(remotePath).toBe(
        "/home/mock/.braid/attachments/mock/测试 报告.pdf",
      );
    } finally {
      await api.sshHostDelete(savedHost.id);
    }
  });
});

describe("NewTaskView SSH automatic upload", () => {
  function setupStores(workspaceId: string | null) {
    useSshHostsStore.setState({ hosts: [sshHost] });
    useWorkspacesStore.setState({
      workspaces: [sshWorkspace, localWorkspace],
      activeWorkspaceId: workspaceId,
    });
    useProvidersStore.setState({
      providers: [localCodexProvider, sshCodexProvider],
    });
    useUiStore.getState().openNewTask(workspaceId);
  }

  test("uploads source=local files for SSH project sessions while leaving workspace @ files intact", async () => {
    setupStores(sshWorkspace.id);
    const uploadSpy = vi
      .spyOn(api, "sshUploadAttachment")
      .mockResolvedValue(
        "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/方案.pdf",
      );
    const createSpy = vi.spyOn(api, "taskCreate").mockResolvedValue({
      id: "task-ssh-new",
      workspaceId: sshWorkspace.id,
      title: "SSH 新任务",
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
      lastEventSeq: 0,
    });
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "providerCommands").mockResolvedValue([]);
    vi.spyOn(api, "workspaceGitBranches").mockResolvedValue({
      current: "main",
      detachedHead: null,
      branches: ["main"],
      isDirty: false,
    });

    useDraftsStore.getState().update(`new:${sshWorkspace.id}`, () => ({
      text: "请结合附件分析代码",
      images: [],
      files: [
        {
          id: "local-1",
          path: "C:/Users/alice/方案.pdf",
          name: "方案.pdf",
          source: "local",
        },
        {
          id: "ws-1",
          path: "src/lib.rs",
          name: "lib.rs",
          source: "workspace",
        },
      ],
    }));

    render(createElement(TooltipProvider, null, createElement(NewTaskView)));
    fireEvent.click(screen.getByRole("button", { name: "创建并打开任务" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith("dev", "C:/Users/alice/方案.pdf");
    expect(createSpy.mock.calls[0]?.[0].initialPrompt).toEqual([
      { text: { text: "请结合附件分析代码" } },
      {
        fileRef: {
          path: "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/方案.pdf",
          range: null,
        },
      },
      { fileRef: { path: "src/lib.rs", range: null } },
    ]);
  });

  test("uploads source=local files for SSH project-free scratch sessions via remote provider hostId", async () => {
    // Only remote SSH provider ready so free chat selects ssh:dev:codex
    useSshHostsStore.setState({ hosts: [sshHost] });
    useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
    useProvidersStore.setState({ providers: [sshCodexProvider] });
    useUiStore.getState().openNewTask(null);

    const uploadSpy = vi
      .spyOn(api, "sshUploadAttachment")
      .mockResolvedValue(
        "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/note.md",
      );
    const createSpy = vi.spyOn(api, "taskCreate").mockResolvedValue({
      id: "task-ssh-scratch",
      workspaceId: SCRATCH_WORKSPACE_ID,
      title: "SSH 自由会话",
      provider: "ssh:dev:codex",
      model: null,
      mode: null,
      effort: null,
      approvalPolicy: "ask",
      status: "idle",
      unread: false,
      cwd: "/home/alice/.braid/scratch",
      worktree: null,
      providerSessionId: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      lastEventSeq: 0,
    });
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "providerCommands").mockResolvedValue([]);

    useDraftsStore.getState().update(`new:${SCRATCH_WORKSPACE_ID}`, () => ({
      text: "帮我总结这篇文档",
      images: [],
      files: [
        {
          id: "local-scratch-1",
          path: "D:/docs/note.md",
          name: "note.md",
          source: "local",
        },
      ],
    }));

    render(createElement(TooltipProvider, null, createElement(NewTaskView)));
    fireEvent.click(screen.getByRole("button", { name: "创建并打开任务" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith("dev", "D:/docs/note.md");
    expect(createSpy.mock.calls[0]?.[0].initialPrompt).toEqual([
      { text: { text: "帮我总结这篇文档" } },
      {
        fileRef: {
          path: "/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/note.md",
          range: null,
        },
      },
    ]);
  });

  test("preserves draft and shows error when upload fails, and does not re-upload cached files on retry", async () => {
    setupStores(sshWorkspace.id);
    let failSecond = true;
    const uploadSpy = vi
      .spyOn(api, "sshUploadAttachment")
      .mockImplementation(async (_hostId, localPath) => {
        if (localPath.endsWith("second.pdf") && failSecond) {
          throw { code: "invalid_path", message: "附件大小超过 20 MiB 上限" };
        }
        return `/home/alice/.braid/attachments/01JABCDEFGHJKMNPQRSTVWXYZ0/${localPath.split("/").at(-1)}`;
      });
    const createSpy = vi.spyOn(api, "taskCreate").mockResolvedValue({
      id: "task-ssh-retry",
      workspaceId: sshWorkspace.id,
      title: "重试任务",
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
      lastEventSeq: 0,
    });
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "providerCommands").mockResolvedValue([]);
    vi.spyOn(api, "workspaceGitBranches").mockResolvedValue({
      current: "main",
      detachedHead: null,
      branches: ["main"],
      isDirty: false,
    });

    const draftKey = `new:${sshWorkspace.id}`;
    useDraftsStore.getState().update(draftKey, () => ({
      text: "检查两个文件",
      images: [],
      files: [
        {
          id: "f1",
          path: "C:/tmp/first.md",
          name: "first.md",
          source: "local",
        },
        {
          id: "f2",
          path: "C:/tmp/second.pdf",
          name: "second.pdf",
          source: "local",
        },
      ],
    }));

    render(createElement(TooltipProvider, null, createElement(NewTaskView)));
    fireEvent.click(screen.getByRole("button", { name: "创建并打开任务" }));

    await waitFor(() => {
      expect(
        screen.getByText(/无法上传附件「second\.pdf」到远程主机/),
      ).toBeTruthy();
    });
    expect(createSpy).not.toHaveBeenCalled();
    // Draft is preserved with first.md already cached
    const savedDraft = useDraftsStore.getState().drafts[draftKey];
    expect(savedDraft?.text).toBe("检查两个文件");
    expect(savedDraft?.files?.[0].uploadedHostId).toBe("dev");

    // Retry after transient failure resolves: first.md is NOT uploaded again
    failSecond = false;
    fireEvent.click(screen.getByRole("button", { name: "创建并打开任务" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadSpy).toHaveBeenCalledTimes(3);
    expect(uploadSpy).toHaveBeenNthCalledWith(1, "dev", "C:/tmp/first.md");
    expect(uploadSpy).toHaveBeenNthCalledWith(2, "dev", "C:/tmp/second.pdf");
    expect(uploadSpy).toHaveBeenNthCalledWith(3, "dev", "C:/tmp/second.pdf");
  });

  test("never uploads attachments for local projects", async () => {
    setupStores(localWorkspace.id);
    const uploadSpy = vi.spyOn(api, "sshUploadAttachment");
    const createSpy = vi.spyOn(api, "taskCreate").mockResolvedValue({
      id: "task-local-new",
      workspaceId: localWorkspace.id,
      title: "本地任务",
      provider: "codex",
      model: null,
      mode: null,
      effort: null,
      approvalPolicy: "ask",
      status: "idle",
      unread: false,
      cwd: localWorkspace.path,
      worktree: null,
      providerSessionId: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
      lastEventSeq: 0,
    });
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "providerCommands").mockResolvedValue([]);
    vi.spyOn(api, "workspaceGitBranches").mockResolvedValue({
      current: "main",
      detachedHead: null,
      branches: ["main"],
      isDirty: false,
    });

    useDraftsStore.getState().update(`new:${localWorkspace.id}`, () => ({
      text: "分析本地文件",
      images: [],
      files: [
        {
          id: "local-doc",
          path: "D:/shared/spec.md",
          name: "spec.md",
          source: "local",
        },
      ],
    }));

    render(createElement(TooltipProvider, null, createElement(NewTaskView)));
    fireEvent.click(screen.getByRole("button", { name: "创建并打开任务" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(createSpy.mock.calls[0]?.[0].initialPrompt).toEqual([
      { text: { text: "分析本地文件" } },
      { fileRef: { path: "D:/shared/spec.md", range: null } },
    ]);
  });
});
