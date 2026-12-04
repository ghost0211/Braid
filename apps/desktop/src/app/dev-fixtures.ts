import type {
  ProviderInfo,
  Task,
  TaskStatus,
  Workspace,
} from "@braid/protocol-ts";
import { isMockApi } from "../lib/ipc";

const now = Date.now();
const braid = "demo-braid";
const erow = "demo-erow";

export const demoWorkspaces: Workspace[] = [
  {
    id: braid,
    name: "Braid",
    path: "D:/demo/Braid",
    isGit: true,
    defaultProvider: "agy",
    createdAt: now,
  },
  {
    id: erow,
    name: "erow-api",
    path: "D:/demo/erow-api",
    isGit: true,
    defaultProvider: "codex",
    createdAt: now,
  },
];

export const demoProviders: ProviderInfo[] = ["agy", "codex", "claude"].map(
  (id) => ({
    id,
    displayName: id,
    status: id === "claude" ? "notLoggedIn" : "ready",
    version: "示例",
    executable: null,
    statusDetail: id === "claude" ? "尚未登录" : null,
    capabilities: {
      loadSession: true,
      setModel: true,
      setMode: true,
      images: true,
      slashCommands: true,
      plan: true,
      usage: false,
    },
  }),
);

function task(
  id: string,
  title: string,
  status: TaskStatus,
  provider: string,
  minutes: number,
  extra: Partial<Task> = {},
): Task {
  const workspaceId = extra.workspaceId ?? braid;
  const cwd =
    demoWorkspaces.find((workspace) => workspace.id === workspaceId)?.path ??
    "";
  return {
    id: `demo-${id}`,
    title,
    status,
    provider,
    workspaceId,
    cwd,
    model: provider === "agy" ? "Gemini 4 Neon" : null,
    mode: null,
    effort: "high",
    approvalPolicy: "ask",
    unread: false,
    worktree: null,
    providerSessionId: null,
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: now - 86_400_000,
    updatedAt: now - minutes * 60_000,
    lastEventSeq: 0,
    ...extra,
  };
}

export const demoTasks = [
  task("otp", "重构登录流程支持 OTP", "running", "agy", 3, {
    diffStats: { files: 4, additions: 128, deletions: 41 },
    worktree: {
      path: "D:/demo/Braid-otp",
      branch: "braid/login-otp",
      baseBranch: "main",
      baseCommit: "demo",
    },
  }),
  task("ci", "修复 CI 构建失败", "idle", "codex", 12, {
    unread: true,
    pinned: true,
    diffStats: { files: 2, additions: 8, deletions: 2 },
  }),
  task("auth", "为 auth 模块补单元测试", "awaitingApproval", "codex", 1),
  task("theme", "设置页面暗色主题适配", "running", "agy", 5, {
    diffStats: { files: 3, additions: 56, deletions: 9 },
  }),
  task("ipc", "梳理 IPC 契约文档", "idle", "claude", 1440),
  task("pagination", "订单接口分页性能优化", "running", "codex", 8, {
    workspaceId: erow,
  }),
  task("migration", "迁移脚本幂等改造", "failed", "agy", 32, {
    workspaceId: erow,
  }),
  task("docs", "接口文档生成", "idle", "agy", 2880, { workspaceId: erow }),
  task("starting", "启动接口检查", "starting", "agy", 60, {
    workspaceId: erow,
  }),
  task("cancelled", "已暂停的构建排查", "cancelled", "codex", 120, {
    workspaceId: erow,
  }),
  task("disconnected", "会话恢复验证", "disconnected", "claude", 180, {
    workspaceId: erow,
  }),
  task("archive", "旧版接口迁移记录", "idle", "agy", 5760, {
    archived: true,
    workspaceId: erow,
  }),
];

/** Temporary shell preview while WP-02 is unavailable. */
export function wantsDevFixtures() {
  return (
    isMockApi &&
    (import.meta.env.MODE === "mock" ||
      new URLSearchParams(location.search).get("demo") === "1") &&
    new URLSearchParams(location.search).get("demo") !== "0"
  );
}
