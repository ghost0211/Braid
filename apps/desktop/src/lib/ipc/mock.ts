import type {
  ProviderId,
  ProviderInfo,
  Settings,
  Task,
  TaskId,
  Workspace,
} from "@braid/protocol-ts";
import type { BraidApi, Unsubscribe } from "./types";

function emptyProvider(id: ProviderId): ProviderInfo {
  return {
    id,
    displayName: "",
    status: "notInstalled",
    version: null,
    executable: null,
    capabilities: {
      loadSession: false,
      setModel: false,
      setMode: false,
      images: false,
      slashCommands: false,
      plan: false,
      usage: false,
    },
    statusDetail: null,
  };
}

function emptyWorkspace(path: string): Workspace {
  return {
    id: "",
    name: "",
    path,
    isGit: false,
    defaultProvider: null,
    createdAt: 0,
  };
}

function emptyTask(id: TaskId): Task {
  return {
    id,
    workspaceId: "",
    title: "",
    provider: "",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "",
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    lastEventSeq: 0,
  };
}

function emptySettings(): Settings {
  return {
    theme: "dark",
    density: "compact",
    fontSize: 13,
    enterToSend: true,
    defaultProvider: null,
    defaultApprovalPolicy: "ask",
    maxConcurrentTasks: 0,
    idleReclaimMinutes: 30,
    externalEditor: null,
    rawLogRetentionDays: 0,
    locale: "zh-CN",
    onboarded: false,
  };
}

const emptySubscription = (): Unsubscribe => () => undefined;

/** Creates the stateless mock used before WP-02 adds fixture playback. */
export function createMockApi(): BraidApi {
  return {
    providerList: async () => [],
    providerProbe: async (id) => emptyProvider(id),
    providerModels: async () => [],
    providerUsage: async () => null,

    workspaceList: async () => [],
    workspaceAdd: async (path) => emptyWorkspace(path),
    workspaceRemove: async () => undefined,
    workspaceOpenExternal: async () => undefined,
    workspaceSearchFiles: async () => [],

    taskList: async () => [],
    taskGet: async (id) => emptyTask(id),
    taskCreate: async (input) => ({
      ...emptyTask(""),
      workspaceId: input.workspaceId,
      provider: input.provider,
      title: input.title ?? "",
      model: input.model ?? null,
      mode: input.mode ?? null,
      effort: input.effort ?? null,
      approvalPolicy: input.approvalPolicy,
    }),
    taskEvents: async () => [],
    taskPrompt: async () => "",
    taskCancel: async () => undefined,
    taskSetModel: async () => undefined,
    taskSetMode: async () => undefined,
    taskUpdate: async (id, patch) => ({
      ...emptyTask(id),
      title: patch.title ?? "",
      pinned: patch.pinned ?? false,
      archived: patch.archived ?? false,
      unread: patch.unread ?? false,
    }),
    taskDelete: async () => undefined,
    taskRetry: async () => undefined,

    approvalRespond: async () => undefined,
    approvalListPending: async () => [],

    gitStatus: async () => ({
      branch: null,
      ahead: 0,
      behind: 0,
      changed: 0,
      untracked: 0,
      isWorktree: false,
    }),

    diffTask: async () => [],
    diffTurn: async () => [],
    diffFile: async (_id, path) => ({
      path,
      oldText: null,
      newText: null,
      unified: "",
      binary: false,
    }),

    fileRead: async () => ({ binary: false, size: 0 }),
    fileRevert: async () => undefined,

    worktreeMerge: async () => undefined,
    worktreeDiscard: async () => undefined,
    worktreeCommit: async () => undefined,

    settingsGet: async () => emptySettings(),
    settingsSet: async (settings) => settings,
    diagnosticsRawLog: async () => "",

    terminalOpen: async () => "",
    terminalWrite: async () => undefined,
    terminalResize: async () => undefined,
    terminalClose: async () => undefined,

    onTaskEvent: emptySubscription,
    onTaskUpdated: emptySubscription,
    onProviderUpdated: emptySubscription,
    onNotification: emptySubscription,
  };
}
