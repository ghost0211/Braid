import type {
  Comparison,
  ExternalSessionInfo,
  FileDiff,
  FileDiffSummary,
  GitBranchList,
  ModeInfo,
  ModelInfo,
  PendingApproval,
  PendingQuestion,
  ProviderId,
  ProviderInfo,
  ProviderUsage,
  Settings,
  SlashCommand,
  Task,
  TaskEventEnvelope,
  Workspace,
} from "@braid/protocol-ts";
import { getDiffFixture } from "./fixtures";

export interface MockFileEntry {
  text?: string;
  binary: boolean;
  size: number;
}

export interface TaskDiffStore {
  summaries: FileDiffSummary[];
  files: Record<string, FileDiff>;
  byTurn: Record<
    string,
    { summaries: FileDiffSummary[]; files: Record<string, FileDiff> }
  >;
}

export interface SeedState {
  providers: ProviderInfo[];
  externalSessions: ExternalSessionInfo[];
  modelsByProvider: Record<ProviderId, ModelInfo[]>;
  modesByProvider: Record<ProviderId, ModeInfo[]>;
  usageByProvider: Record<ProviderId, ProviderUsage | null>;
  commands: SlashCommand[];
  commandsByProvider: Record<ProviderId, SlashCommand[]>;
  workspaces: Workspace[];
  workspaceBranches: Record<string, GitBranchList>;
  workspaceFiles: Record<string, string[]>;
  fileContents: Record<string, MockFileEntry>;
  tasks: Task[];
  eventsByTask: Record<string, TaskEventEnvelope[]>;
  diffsByTask: Record<string, TaskDiffStore>;
  comparisons: Comparison[];
  pendingApprovals: PendingApproval[];
  pendingQuestions: PendingQuestion[];
  settings: Settings;
}

const BASE_TS = 1_796_364_000_000;

export function createSeedState(): SeedState {
  const toolHeavyDiff = getDiffFixture("tool-heavy");
  const cjkDiff = getDiffFixture("cjk-paths");

  const providers: ProviderInfo[] = [
    {
      id: "agy",
      displayName: "Antigravity (agy)",
      status: "ready",
      version: "1.5.27",
      executable: "C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe",
      capabilities: {
        loadSession: true,
        setModel: true,
        setMode: true,
        images: true,
        slashCommands: true,
        plan: true,
        usage: true,
      },
      statusDetail: null,
    },
    {
      id: "codex",
      displayName: "Codex",
      status: "ready",
      version: "0.174.0",
      executable: "C:\\Users\\demo\\AppData\\Local\\codex\\codex.exe",
      capabilities: {
        loadSession: true,
        setModel: true,
        setMode: false,
        images: true,
        slashCommands: true,
        plan: true,
        usage: true,
      },
      statusDetail: null,
    },
    {
      id: "claude",
      displayName: "Claude Code",
      status: "notLoggedIn",
      version: "2.1.18",
      executable: "C:\\Users\\demo\\.local\\bin\\claude.exe",
      capabilities: {
        loadSession: true,
        setModel: true,
        setMode: true,
        images: true,
        slashCommands: true,
        plan: true,
        usage: true,
      },
      statusDetail: "请在终端运行 `claude auth login` 完成登录后重新检测。",
    },
    {
      id: "kimi",
      displayName: "Kimi Code",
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
    },
    {
      id: "minimax",
      displayName: "MiniMax Code",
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
    },
    {
      id: "mock",
      displayName: "Mock Agent",
      status: "ready",
      version: "0.1.0-mock",
      executable: "mock://in-process",
      capabilities: {
        loadSession: true,
        setModel: true,
        setMode: true,
        images: true,
        slashCommands: true,
        plan: true,
        usage: true,
      },
      statusDetail: null,
    },
  ];

  const modelsByProvider: Record<ProviderId, ModelInfo[]> = {
    agy: [
      {
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        efforts: ["low", "medium", "high", "xHigh"],
        isDefault: true,
      },
      {
        id: "gemini-4-carbon",
        displayName: "Gemini 4 Carbon",
        efforts: ["low", "medium", "high"],
        isDefault: false,
      },
      {
        id: "gemini-4-hydrogen",
        displayName: "Gemini 4 Hydrogen",
        efforts: ["low", "medium", "high", "xHigh"],
        isDefault: false,
      },
      {
        id: "gemini-pro-orchestrator",
        displayName: "Orchestrator (Carbon)",
        efforts: [],
        isDefault: false,
      },
      {
        id: "claude-sonnet-5-5",
        displayName: "Claude Sonnet 5.5",
        efforts: ["low", "medium", "high"],
        isDefault: false,
      },
    ],
    codex: [
      {
        id: "gpt-5.3-codex",
        displayName: "GPT-5.3 Codex",
        efforts: ["low", "medium", "high", "xHigh"],
        isDefault: true,
      },
      {
        id: "gpt-5.2-codex",
        displayName: "GPT-5.2 Codex",
        efforts: ["low", "medium", "high"],
        isDefault: false,
      },
    ],
    claude: [
      {
        id: "claude-sonnet-4-5",
        displayName: "Claude Sonnet 4.5",
        efforts: ["low", "medium", "high"],
        isDefault: true,
      },
      {
        id: "claude-opus-4-5",
        displayName: "Claude Opus 4.5",
        efforts: ["medium", "high", "max"],
        isDefault: false,
      },
    ],
    kimi: [
      {
        id: "kimi-k2.5",
        displayName: "Kimi K2.5",
        efforts: ["low", "medium", "high"],
        isDefault: true,
      },
      {
        id: "kimi-k2-thinking",
        displayName: "Kimi K2 Thinking",
        efforts: ["low", "high"],
        isDefault: false,
      },
    ],
    minimax: [
      {
        id: "MiniMax-M2.5",
        displayName: "MiniMax M2.5",
        efforts: ["low", "medium", "high"],
        isDefault: true,
      },
      {
        id: "MiniMax-M2.5-highspeed",
        displayName: "MiniMax M2.5 Highspeed",
        efforts: [],
        isDefault: false,
      },
    ],
    mock: [
      {
        id: "mock-fast",
        displayName: "Mock Fast",
        efforts: ["low", "medium", "high", "xHigh"],
        isDefault: true,
      },
      {
        id: "mock-pro",
        displayName: "Mock Pro",
        efforts: ["low", "medium", "high"],
        isDefault: false,
      },
      {
        id: "mock-orchestrator",
        displayName: "Mock Orchestrator",
        efforts: [],
        isDefault: false,
      },
    ],
  };

  const defaultModes: ModeInfo[] = [
    {
      id: "default",
      displayName: "Default",
      description:
        "Ask before edits and commands, per your permission settings.",
    },
    {
      id: "accept-edits",
      displayName: "Accept edits",
      description: "Approve file edits in the workspace without asking.",
    },
    {
      id: "auto",
      displayName: "Auto",
      description:
        "Approve edits and safe commands; ask before irreversible actions.",
    },
    {
      id: "plan",
      displayName: "Plan",
      description: "Plan carefully before executing a task.",
    },
  ];

  const modesByProvider: Record<ProviderId, ModeInfo[]> = {
    agy: defaultModes,
    codex: [defaultModes[0]],
    claude: defaultModes,
    kimi: defaultModes,
    minimax: defaultModes,
    mock: defaultModes,
  };

  const usageNow = Date.now();
  const usageByProvider: Record<ProviderId, ProviderUsage | null> = {
    agy: {
      items: [
        {
          label: "Gemini · 每周",
          usedPercent: 41.7,
          resetsAt: usageNow + 86_400_000 * 3 + 3_600_000 * 14,
          detail:
            "You have used some of your weekly limit. Your limit will reset in 3 days 14 hours.",
        },
        {
          label: "Gemini · 5 小时",
          usedPercent: 10.0,
          resetsAt: usageNow + 3_600_000 * 3 + 60_000 * 18,
          detail:
            "You have used some of your 5-hour limit. Your limit will reset in 3 hours 18 minutes.",
        },
        {
          label: "Claude / GPT · 每周",
          usedPercent: 84.0,
          resetsAt: usageNow + 86_400_000 * 5 + 3_600_000 * 6,
          detail:
            "You have used most of your weekly limit. Your limit will reset in 5 days 6 hours.",
        },
        {
          label: "Claude / GPT · 5 小时",
          usedPercent: 23.9,
          resetsAt: usageNow + 3_600_000 * 2 + 60_000 * 42,
          detail: null,
        },
      ],
      fetchedAt: usageNow,
    },
    codex: null,
    claude: null,
    kimi: null,
    minimax: null,
    mock: {
      items: [
        {
          label: "Mock · 5 小时",
          usedPercent: 12.5,
          resetsAt: usageNow + 3_600_000 * 4,
          detail: "本地 fixture 回放，不消耗配额",
        },
      ],
      fetchedAt: usageNow,
    },
  };

  const commands: SlashCommand[] = [
    {
      name: "mock",
      description: "回放指定的 mock fixture 场景",
      inputHint: "<scenario>",
    },
    {
      name: "plan",
      description: "先规划实施步骤再修改代码",
      inputHint: null,
    },
    {
      name: "compact",
      description: "压缩当前会话上下文",
      inputHint: null,
    },
    {
      name: "goal",
      description: "持续推进直至目标全部验收通过",
      inputHint: "<goal>",
    },
  ];

  const commandsByProvider: Record<ProviderId, SlashCommand[]> = {
    agy: [
      {
        name: "goal",
        description: "持续推进直至目标全部验收通过",
        inputHint: "<goal>",
      },
      {
        name: "compact",
        description: "压缩当前会话上下文，释放上下文窗口",
        inputHint: null,
      },
      {
        name: "plan",
        description: "执行前先细致规划实施步骤",
        inputHint: null,
      },
      {
        name: "browser",
        description: "调用内置浏览器 Agent 处理网页交互任务",
        inputHint: null,
      },
      {
        name: "schedule",
        description: "创建定时或周期性自动化提醒任务",
        inputHint: null,
      },
      {
        name: "grill-me",
        description: "通过交互式访谈逐项对齐设计方案",
        inputHint: null,
      },
      {
        name: "teamwork",
        description: "启动多 Agent 协作处理大型项目",
        inputHint: null,
      },
      {
        name: "learn",
        description: "复盘本次经验并沉淀为可复用技能或规则",
        inputHint: null,
      },
      {
        name: "boost",
        description: "启用深度规划与多视角核验编排模式",
        inputHint: null,
      },
      {
        name: "code-reviewer",
        description: "以只读方式审查改动并输出可执行修改建议",
        inputHint: null,
      },
      {
        name: "stitch::generate-design",
        description: "根据提示词或设计稿生成 Stitch 界面方案",
        inputHint: null,
      },
      {
        name: "mock",
        description: "回放指定的 mock fixture 场景",
        inputHint: "<scenario>",
      },
    ],
    codex: [
      {
        name: "compact",
        description: "压缩当前会话上下文，释放上下文窗口",
        inputHint: null,
      },
      {
        name: "review",
        description:
          "审阅当前未提交改动，或指定 branch:<分支名> / 自定义审阅说明",
        inputHint: "[branch:<分支名> | 审阅说明]",
      },
      {
        name: "plan",
        description: "切换为规划模式（可附带任务描述直接开始规划）",
        inputHint: "[任务描述]",
      },
      {
        name: "default",
        description: "切回默认执行模式（可附带任务描述继续执行）",
        inputHint: "[任务描述]",
      },
      {
        name: "goal",
        description: "设置当前会话目标（/goal <目标> 或 /goal clear 清除）",
        inputHint: "<目标> | clear",
      },
      {
        name: "review-pr",
        description: "全面审阅当前 PR 变更并给出风险点",
        inputHint: null,
      },
      {
        name: "stitch::generate-design",
        description: "根据提示词生成 Stitch 页面设计",
        inputHint: null,
      },
      {
        name: "mock",
        description: "回放指定的 mock fixture 场景",
        inputHint: "<scenario>",
      },
    ],
    claude: commands,
    kimi: commands,
    minimax: commands,
    mock: commands,
  };

  const workspaces: Workspace[] = [
    {
      id: "ws-braid",
      name: "Braid",
      path: "D:\\proj\\Braid",
      isGit: true,
      defaultProvider: "agy",
      pinned: false,
      archived: false,
      createdAt: BASE_TS,
    },
    {
      id: "ws-erow-api",
      name: "erow-api",
      path: "D:\\工作空间\\erow-api 服务端",
      isGit: true,
      defaultProvider: "codex",
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 10_000,
    },
  ];

  const workspaceBranches: Record<string, GitBranchList> = {
    "ws-braid": {
      current: "main",
      detachedHead: null,
      branches: ["main", "feat/slash-commands", "fix/windows-paths"],
      isDirty: false,
    },
    "ws-erow-api": {
      current: "develop",
      detachedHead: null,
      branches: ["develop", "main", "release/v2.4"],
      isDirty: true,
    },
  };

  const workspaceFiles: Record<string, string[]> = {
    "ws-braid": [
      "README.md",
      "package.json",
      "src/auth/login.ts",
      "src/auth/otp.ts",
      "src/auth/password.ts",
      "src/auth/types.ts",
      "tests/login.spec.ts",
      "scripts/check-migration.mjs",
      "logs/slow-query.log",
      "assets/logo.png",
    ],
    "ws-erow-api": [
      "README.md",
      "文档/设计 规范/说明 文档.txt",
      "文档/设计 规范/归档 记录.md",
      "src/routes/orders.ts",
      "src/db/pool.ts",
      "tests/orders.spec.ts",
    ],
  };

  const encoder = new TextEncoder();
  const textEntry = (text: string): MockFileEntry => ({
    text,
    binary: false,
    size: encoder.encode(text).byteLength,
  });

  const fileContents: Record<string, MockFileEntry> = {
    "README.md": textEntry(
      "# Braid Mock Workspace\n\n本地前端与核心联调用模拟仓库。\n",
    ),
    "package.json": textEntry(
      '{\n  "name": "braid-demo",\n  "private": true,\n  "scripts": {\n    "test": "vitest run"\n  }\n}\n',
    ),
    "src/auth/types.ts": textEntry(
      'import type { OtpChallenge } from "./otp";\n\nexport interface LoginRequest {\n  username: string;\n  password: string;\n  otpCode?: string;\n}\n\nexport type LoginResult =\n  | { ok: true; userId: string; token: string }\n  | { ok: false; reason: "invalid_credentials" | "invalid_otp" };\n\nexport interface UserRecord {\n  id: string;\n  otpEnabled: boolean;\n  activeOtp: OtpChallenge | null;\n}\n',
    ),
    "src/auth/password.ts": textEntry(
      'import type { UserRecord } from "./types";\n\nexport async function verifyPassword(\n  username: string,\n  password: string,\n): Promise<UserRecord | null> {\n  if (username === "otp-user" && password === "secret") {\n    return {\n      id: "u_42",\n      otpEnabled: true,\n      activeOtp: { userId: "u_42", code: "482910", expiresAt: 60_000 },\n    };\n  }\n  return null;\n}\n',
    ),
    "scripts/check-migration.mjs": textEntry(
      'console.log("Checking 12 SQLite migrations in dry-run mode...");\nconsole.log("All 12 migrations validated cleanly.");\n',
    ),
    "logs/slow-query.log": textEntry(
      "[14:02:11] 842ms SELECT * FROM events WHERE task_id = ? ORDER BY seq\n[14:02:14] 615ms SELECT * FROM tasks WHERE workspace_id = ? AND archived = 0\n",
    ),
    "assets/logo.png": {
      binary: true,
      size: 2048,
    },
  };

  if (toolHeavyDiff) {
    for (const [path, diff] of Object.entries(toolHeavyDiff.files)) {
      if (diff.newText !== null) {
        fileContents[path] = textEntry(diff.newText);
      }
    }
  }
  if (cjkDiff) {
    for (const [path, diff] of Object.entries(cjkDiff.files)) {
      if (diff.newText !== null) {
        fileContents[path] = textEntry(diff.newText);
      }
    }
  }

  const toolHeavySummary = toolHeavyDiff?.summaries ?? [];
  const toolHeavyAdditions = toolHeavySummary.reduce(
    (sum, s) => sum + s.additions,
    0,
  );
  const toolHeavyDeletions = toolHeavySummary.reduce(
    (sum, s) => sum + s.deletions,
    0,
  );

  const tasks: Task[] = [
    {
      id: "task-idle-unread",
      workspaceId: "ws-braid",
      title: "登录流程补充 OTP 校验",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      status: "idle",
      unread: true,
      cwd: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\otp-login",
      worktree: {
        path: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\otp-login",
        branch: "braid/otp-login",
        baseBranch: "main",
        baseCommit: "a1b2c3d4",
      },
      providerSessionId: "agy-session-seed-1",
      diffStats: {
        files: toolHeavySummary.length,
        additions: toolHeavyAdditions,
        deletions: toolHeavyDeletions,
      },
      pinned: true,
      archived: false,
      createdAt: BASE_TS + 100_000,
      updatedAt: BASE_TS + 480_000,
      lastEventSeq: 5,
    },
    {
      id: "task-running",
      workspaceId: "ws-braid",
      title: "梳理会话虚拟滚动性能",
      provider: "agy",
      model: "gemini-4-hydrogen",
      mode: "accept-edits",
      effort: "medium",
      approvalPolicy: "autoEdit",
      status: "running",
      unread: false,
      cwd: "D:\\proj\\Braid",
      worktree: null,
      providerSessionId: "agy-session-seed-2",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 200_000,
      updatedAt: BASE_TS + 520_000,
      lastEventSeq: 4,
    },
    {
      id: "task-awaiting",
      workspaceId: "ws-braid",
      title: "运行数据库迁移预检脚本",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      status: "awaitingApproval",
      unread: false,
      cwd: "D:\\proj\\Braid",
      worktree: null,
      providerSessionId: "agy-session-seed-3",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 260_000,
      updatedAt: BASE_TS + 540_000,
      lastEventSeq: 6,
    },
    {
      id: "task-questionnaire-agy",
      workspaceId: "ws-braid",
      title: "确认发布策略与回归范围",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      status: "idle",
      unread: false,
      cwd: "D:\\proj\\Braid",
      worktree: null,
      providerSessionId: "agy-session-seed-q1",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 270_000,
      updatedAt: BASE_TS + 550_000,
      lastEventSeq: 7,
    },
    {
      id: "task-starting",
      workspaceId: "ws-erow-api",
      title: "初始化接口性能压测环境",
      provider: "codex",
      model: "gpt-5.3-codex",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      status: "starting",
      unread: false,
      cwd: "D:\\工作空间\\erow-api 服务端",
      worktree: null,
      providerSessionId: null,
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 310_000,
      updatedAt: BASE_TS + 550_000,
      lastEventSeq: 0,
    },
    {
      id: "task-failed",
      workspaceId: "ws-erow-api",
      title: "分析慢查询日志",
      provider: "codex",
      model: "gpt-5.3-codex",
      mode: "default",
      effort: "medium",
      approvalPolicy: "ask",
      status: "failed",
      unread: true,
      cwd: "D:\\工作空间\\erow-api 服务端",
      worktree: null,
      providerSessionId: "codex-session-seed-5",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 340_000,
      updatedAt: BASE_TS + 490_000,
      lastEventSeq: 4,
    },
    {
      id: "task-cancelled",
      workspaceId: "ws-erow-api",
      title: "生成 200 条数据结构释义",
      provider: "agy",
      model: "gemini-4-hydrogen",
      mode: "auto",
      effort: "low",
      approvalPolicy: "fullAuto",
      status: "cancelled",
      unread: false,
      cwd: "D:\\工作空间\\erow-api 服务端",
      worktree: null,
      providerSessionId: "agy-session-seed-6",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 370_000,
      updatedAt: BASE_TS + 470_000,
      lastEventSeq: 3,
    },
    {
      id: "task-disconnected",
      workspaceId: "ws-braid",
      title: "历史会话（自动重连验证）",
      provider: "mock",
      model: "mock-fast",
      mode: "default",
      effort: "medium",
      approvalPolicy: "ask",
      status: "disconnected",
      unread: false,
      cwd: "D:\\proj\\Braid",
      worktree: null,
      providerSessionId: "mock-session-prev",
      diffStats: { files: 0, additions: 0, deletions: 0 },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 120_000,
      updatedAt: BASE_TS + 300_000,
      lastEventSeq: 1,
    },
    {
      id: "task-archived",
      workspaceId: "ws-erow-api",
      title: "修复 Windows 中文路径解析",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      status: "idle",
      unread: false,
      cwd: "D:\\工作空间\\erow-api 服务端",
      worktree: null,
      providerSessionId: "agy-session-seed-8",
      diffStats: {
        files: cjkDiff?.summaries.length ?? 0,
        additions:
          cjkDiff?.summaries.reduce((sum, s) => sum + s.additions, 0) ?? 0,
        deletions:
          cjkDiff?.summaries.reduce((sum, s) => sum + s.deletions, 0) ?? 0,
      },
      pinned: false,
      archived: true,
      createdAt: BASE_TS + 50_000,
      updatedAt: BASE_TS + 150_000,
      lastEventSeq: 2,
    },
    {
      id: "task-cmp-agy",
      workspaceId: "ws-braid",
      title: "为登录流程补充 OTP 双因素校验 · Antigravity (agy)",
      provider: "agy",
      model: "gemini-4-neon",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      status: "idle",
      unread: false,
      cwd: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\cmp-otp-agy",
      worktree: {
        path: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\cmp-otp-agy",
        branch: "braid/cmp-otp-agy",
        baseBranch: "main",
        baseCommit: "a1b2c3d4",
      },
      providerSessionId: "agy-session-cmp-1",
      diffStats: {
        files: toolHeavySummary.length || 2,
        additions: toolHeavyAdditions || 42,
        deletions: toolHeavyDeletions || 1,
      },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 560_000,
      updatedAt: BASE_TS + 595_000,
      lastEventSeq: 6,
    },
    {
      id: "task-cmp-codex",
      workspaceId: "ws-braid",
      title: "为登录流程补充 OTP 双因素校验 · Codex",
      provider: "codex",
      model: "gpt-5.3-codex",
      mode: "default",
      effort: "high",
      approvalPolicy: "ask",
      status: "idle",
      unread: false,
      cwd: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\cmp-otp-codex",
      worktree: {
        path: "C:\\Users\\demo\\AppData\\Local\\Braid\\worktrees\\Braid-9a4b2c1d\\cmp-otp-codex",
        branch: "braid/cmp-otp-codex",
        baseBranch: "main",
        baseCommit: "a1b2c3d4",
      },
      providerSessionId: "codex-session-cmp-2",
      diffStats: {
        files: 2,
        additions: 31,
        deletions: 4,
      },
      pinned: false,
      archived: false,
      createdAt: BASE_TS + 560_000,
      updatedAt: BASE_TS + 598_000,
      lastEventSeq: 6,
    },
  ];

  const eventsByTask: Record<string, TaskEventEnvelope[]> = {
    "task-idle-unread": [
      {
        taskId: "task-idle-unread",
        seq: 1,
        ts: BASE_TS + 470_000,
        turnId: "turn-seed-idle-1",
        event: {
          type: "turnStarted",
          turnId: "turn-seed-idle-1",
          content: [{ text: { text: "为登录流程补充 OTP 校验并更新单测。" } }],
        },
      },
      {
        taskId: "task-idle-unread",
        seq: 2,
        ts: BASE_TS + 474_000,
        turnId: "turn-seed-idle-1",
        event: {
          type: "messageDelta",
          itemId: "seed-msg-1",
          text: "已新增 `src/auth/otp.ts` 并在 `src/auth/login.ts` 接入校验，`tests/login.spec.ts` 全部通过。",
        },
      },
      {
        taskId: "task-idle-unread",
        seq: 3,
        ts: BASE_TS + 475_000,
        turnId: "turn-seed-idle-1",
        event: {
          type: "messageDone",
          itemId: "seed-msg-1",
        },
      },
      {
        taskId: "task-idle-unread",
        seq: 4,
        ts: BASE_TS + 478_000,
        turnId: "turn-seed-idle-1",
        event: {
          type: "contextUpdated",
          usedTokens: 419840,
          contextWindow: 512000,
          instructionsTokens: 21800,
          lastUsage: {
            input: 41482,
            output: 412,
            cached: 23364,
            reasoning: 115,
          },
        },
      },
      {
        taskId: "task-idle-unread",
        seq: 5,
        ts: BASE_TS + 480_000,
        turnId: "turn-seed-idle-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-seed-idle-1",
          stopReason: "endTurn",
          usage: { input: 41482, output: 412, cached: 23364, reasoning: 115 },
          durationMs: 6420,
        },
      },
    ],
    "task-running": [
      {
        taskId: "task-running",
        seq: 1,
        ts: BASE_TS + 510_000,
        turnId: "turn-seed-running-1",
        event: {
          type: "turnStarted",
          turnId: "turn-seed-running-1",
          content: [
            { text: { text: "分析 5000 条对话记录下的虚拟滚动渲染瓶颈。" } },
          ],
        },
      },
      {
        taskId: "task-running",
        seq: 2,
        ts: BASE_TS + 515_000,
        turnId: "turn-seed-running-1",
        event: {
          type: "reasoningDelta",
          itemId: "seed-thought-2",
          text: "正在检查动态行高测量缓存与 Markdown 代码块懒加载开销…",
        },
      },
      {
        taskId: "task-running",
        seq: 3,
        ts: BASE_TS + 520_000,
        turnId: "turn-seed-running-1",
        event: {
          type: "toolCallStarted",
          itemId: "seed-tool-running-1",
          kind: "search",
          title: "Search useVirtualizer in apps/desktop/src",
          input: { Pattern: "useVirtualizer", Path: "apps/desktop/src" },
          locations: [],
        },
      },
      {
        taskId: "task-running",
        seq: 4,
        ts: BASE_TS + 522_000,
        turnId: "turn-seed-running-1",
        event: {
          type: "contextUpdated",
          usedTokens: 348160,
          contextWindow: 512000,
          instructionsTokens: null,
          lastUsage: {
            input: 30671,
            output: 302,
            cached: 16167,
            reasoning: 91,
          },
        },
      },
    ],
    "task-awaiting": [
      {
        taskId: "task-awaiting",
        seq: 1,
        ts: BASE_TS + 530_000,
        turnId: "turn-seed-await-1",
        event: {
          type: "turnStarted",
          turnId: "turn-seed-await-1",
          content: [{ text: { text: "运行数据库迁移预检脚本。" } }],
        },
      },
      {
        taskId: "task-awaiting",
        seq: 2,
        ts: BASE_TS + 533_000,
        turnId: "turn-seed-await-1",
        event: {
          type: "toolCallStarted",
          itemId: "seed-tool-await-1",
          kind: "execute",
          title: "node scripts/check-migration.mjs --dry-run",
          input: {
            CommandLine: "node scripts/check-migration.mjs --dry-run",
            WaitMsBeforeAsync: 5000,
          },
          locations: [],
        },
      },
      {
        taskId: "task-awaiting",
        seq: 3,
        ts: BASE_TS + 536_000,
        turnId: "turn-seed-await-1",
        event: {
          type: "toolCallUpdated",
          itemId: "seed-tool-await-1",
          status: "pending",
          title: null,
          output: null,
          locations: null,
        },
      },
      {
        taskId: "task-awaiting",
        seq: 4,
        ts: BASE_TS + 538_000,
        turnId: "turn-seed-await-1",
        event: {
          type: "permissionRequested",
          requestId: "r-seed-1",
          itemId: "seed-tool-await-1",
          title: "运行命令：node scripts/check-migration.mjs --dry-run",
          detail: "将在本地工作区以只读 dry-run 模式检查 12 个迁移脚本。",
          options: [
            { id: "allow", label: "Allow", kind: "allowOnce" },
            { id: "deny", label: "Deny", kind: "rejectOnce" },
          ],
        },
      },
      {
        taskId: "task-awaiting",
        seq: 5,
        ts: BASE_TS + 540_000,
        turnId: "turn-seed-await-1",
        event: {
          type: "notice",
          level: "info",
          message: "等待用户确认命令执行权限。",
        },
      },
      {
        taskId: "task-awaiting",
        seq: 6,
        ts: BASE_TS + 541_000,
        turnId: "turn-seed-await-1",
        event: {
          type: "contextUpdated",
          usedTokens: 143360,
          contextWindow: 512000,
          instructionsTokens: null,
          lastUsage: { input: 20278, output: 133, cached: 8022, reasoning: 69 },
        },
      },
    ],
    "task-questionnaire-agy": [
      {
        taskId: "task-questionnaire-agy",
        seq: 1,
        ts: BASE_TS + 542_000,
        turnId: "turn-seed-q-1",
        event: {
          type: "turnStarted",
          turnId: "turn-seed-q-1",
          content: [
            {
              text: {
                text: "帮我规划本周末的 v0.4.0 发布与回归验证方案。",
              },
            },
          ],
        },
      },
      {
        taskId: "task-questionnaire-agy",
        seq: 2,
        ts: BASE_TS + 543_000,
        turnId: "turn-seed-q-1",
        event: {
          type: "toolCallStarted",
          itemId: "call_ask_seed_1",
          kind: "other",
          title: "Run ask_question",
          input: {
            questions: [
              {
                question: "本次 v0.4.0 优先发布到哪个环境？",
                options: [
                  "(Recommended) Staging 预发环境",
                  "Canary 灰度集群",
                  "Production 生产环境",
                ],
                is_multi_select: false,
              },
              {
                question: "上线前需要附带执行哪些自动化回归项？",
                options: [
                  "Rust 协议与离线集成测试",
                  "前端 Vitest 与无障碍门禁",
                  "Edge 桌面端 UI 实机验收",
                ],
                is_multi_select: true,
              },
            ],
          },
          locations: [],
        },
      },
      {
        taskId: "task-questionnaire-agy",
        seq: 3,
        ts: BASE_TS + 544_000,
        turnId: "turn-seed-q-1",
        event: {
          type: "questionRequested",
          requestId: "call_ask_seed_1",
          itemId: "call_ask_seed_1",
          title: "确认发布与回归方案",
          mode: "promptReply",
          questions: [
            {
              id: "q1",
              header: "目标环境",
              prompt: "本次 v0.4.0 优先发布到哪个环境？",
              options: [
                {
                  id: "opt_1",
                  label: "Staging 预发环境",
                  description: "先完整跑通回归验证与灰度监控，风险最低",
                  recommended: true,
                },
                {
                  id: "opt_2",
                  label: "Canary 灰度集群",
                  description: "面向 10% 内部开发者先行验证",
                  recommended: false,
                },
                {
                  id: "opt_3",
                  label: "Production 生产环境",
                  description: "直接全量发布到正式环境",
                  recommended: false,
                },
              ],
              multiSelect: false,
              allowOther: true,
              isSecret: false,
            },
            {
              id: "q2",
              header: "回归验证",
              prompt: "上线前需要附带执行哪些自动化回归项？",
              options: [
                {
                  id: "opt_1",
                  label: "Rust 协议与离线集成测试",
                  description: "覆盖 agy / Codex / Claude / Core",
                  recommended: true,
                },
                {
                  id: "opt_2",
                  label: "前端 Vitest 与无障碍门禁",
                  description: "包含 i18n 零泄漏与 axe 检查",
                  recommended: false,
                },
                {
                  id: "opt_3",
                  label: "Edge 桌面端 UI 实机验收",
                  description: "验证深浅主题与响应式布局",
                  recommended: false,
                },
              ],
              multiSelect: true,
              allowOther: true,
              isSecret: false,
            },
          ],
        },
      },
      {
        taskId: "task-questionnaire-agy",
        seq: 4,
        ts: BASE_TS + 545_000,
        turnId: "turn-seed-q-1",
        event: {
          type: "toolCallUpdated",
          itemId: "call_ask_seed_1",
          status: "pending",
          title: null,
          output: null,
          locations: null,
        },
      },
      {
        taskId: "task-questionnaire-agy",
        seq: 5,
        ts: BASE_TS + 546_000,
        turnId: "turn-seed-q-1",
        event: {
          type: "messageDelta",
          itemId: "seed-msg-q-fallback",
          text: "在生成最终发布脚本之前，请先确认以下两个关键决策：\n\n1. 本次 v0.4.0 优先发布到哪个环境？\n- [1] (Recommended) Staging 预发环境\n- [2] Canary 灰度集群\n- [3] Production 生产环境\n\n2. 上线前需要附带执行哪些自动化回归项？\n- [1] Rust 协议与离线集成测试\n- [2] 前端 Vitest 与无障碍门禁\n- [3] Edge 桌面端 UI 实机验收",
        },
      },
      {
        taskId: "task-questionnaire-agy",
        seq: 6,
        ts: BASE_TS + 547_000,
        turnId: "turn-seed-q-1",
        event: {
          type: "messageDone",
          itemId: "seed-msg-q-fallback",
        },
      },
      {
        taskId: "task-questionnaire-agy",
        seq: 7,
        ts: BASE_TS + 550_000,
        turnId: "turn-seed-q-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-seed-q-1",
          stopReason: "endTurn",
          usage: { input: 18420, output: 268, cached: 9210, reasoning: 112 },
          durationMs: 1420,
        },
      },
    ],
    "task-starting": [],
    "task-failed": [
      {
        taskId: "task-failed",
        seq: 1,
        ts: BASE_TS + 485_000,
        turnId: "turn-seed-failed-1",
        event: {
          type: "turnStarted",
          turnId: "turn-seed-failed-1",
          content: [{ text: { text: "分析慢查询日志并输出索引建议。" } }],
        },
      },
      {
        taskId: "task-failed",
        seq: 2,
        ts: BASE_TS + 488_000,
        turnId: "turn-seed-failed-1",
        event: {
          type: "messageDelta",
          itemId: "seed-msg-failed-1",
          text: "已读取慢查询日志，正在生成索引方案…",
        },
      },
      {
        taskId: "task-failed",
        seq: 3,
        ts: BASE_TS + 489_000,
        turnId: "turn-seed-failed-1",
        event: {
          type: "contextUpdated",
          usedTokens: 152000,
          contextWindow: 475000,
          instructionsTokens: null,
          lastUsage: { input: 13619, output: 117, cached: 9600, reasoning: 42 },
        },
      },
      {
        taskId: "task-failed",
        seq: 4,
        ts: BASE_TS + 490_000,
        turnId: "turn-seed-failed-1",
        event: {
          type: "error",
          message: "Mock provider process exited unexpectedly with code 1",
          recoverable: true,
          raw: '{"exit":1}',
        },
      },
    ],
    "task-cancelled": [
      {
        taskId: "task-cancelled",
        seq: 1,
        ts: BASE_TS + 465_000,
        turnId: "turn-seed-cancel-1",
        event: {
          type: "turnStarted",
          turnId: "turn-seed-cancel-1",
          content: [{ text: { text: "列出 200 条计算机科学核心概念。" } }],
        },
      },
      {
        taskId: "task-cancelled",
        seq: 2,
        ts: BASE_TS + 468_000,
        turnId: "turn-seed-cancel-1",
        event: {
          type: "messageDelta",
          itemId: "seed-msg-cancel-1",
          text: "1. Array: An indexed collection of contiguous elements...",
        },
      },
      {
        taskId: "task-cancelled",
        seq: 3,
        ts: BASE_TS + 470_000,
        turnId: "turn-seed-cancel-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-seed-cancel-1",
          stopReason: "cancelled",
          usage: { input: 13679, output: 303, cached: 0, reasoning: 298 },
          durationMs: 1450,
        },
      },
    ],
    "task-disconnected": [
      {
        taskId: "task-disconnected",
        seq: 1,
        ts: BASE_TS + 300_000,
        turnId: null,
        event: {
          type: "notice",
          level: "warning",
          message: "空闲超时后已断开底层进程，发送新消息时将自动重连。",
        },
      },
    ],
    "task-archived": [
      {
        taskId: "task-archived",
        seq: 1,
        ts: BASE_TS + 145_000,
        turnId: "turn-seed-arch-1",
        event: {
          type: "turnStarted",
          turnId: "turn-seed-arch-1",
          content: [{ text: { text: "验证中文与空格路径的读写与重命名。" } }],
        },
      },
      {
        taskId: "task-archived",
        seq: 2,
        ts: BASE_TS + 150_000,
        turnId: "turn-seed-arch-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-seed-arch-1",
          stopReason: "endTurn",
          usage: { input: 31060, output: 486, cached: 16406, reasoning: 183 },
          durationMs: 2310,
        },
      },
    ],
    "task-cmp-agy": [
      {
        taskId: "task-cmp-agy",
        seq: 1,
        ts: BASE_TS + 561_000,
        turnId: "turn-cmp-agy-1",
        event: {
          type: "turnStarted",
          turnId: "turn-cmp-agy-1",
          content: [
            {
              text: {
                text: "为登录流程补充 OTP 双因素校验，要求防时序攻击、覆盖过期场景并补充单元测试。",
              },
            },
          ],
        },
      },
      {
        taskId: "task-cmp-agy",
        seq: 2,
        ts: BASE_TS + 565_000,
        turnId: "turn-cmp-agy-1",
        event: {
          type: "reasoningDelta",
          itemId: "cmp-agy-thought-1",
          text: "先检查 `src/auth/login.ts` 与 `src/auth/types.ts`，将 OTP 校验逻辑抽离为独立模块 `src/auth/otp.ts`，采用常量时间比较并支持注入 `now` 便于单测。",
        },
      },
      {
        taskId: "task-cmp-agy",
        seq: 3,
        ts: BASE_TS + 572_000,
        turnId: "turn-cmp-agy-1",
        event: {
          type: "toolCallStarted",
          itemId: "cmp-agy-tool-1",
          kind: "edit",
          title: "编辑 src/auth/otp.ts 与 src/auth/login.ts",
          input: { files: ["src/auth/otp.ts", "src/auth/login.ts"] },
          locations: [{ path: "src/auth/otp.ts", line: 1 }],
        },
      },
      {
        taskId: "task-cmp-agy",
        seq: 4,
        ts: BASE_TS + 578_000,
        turnId: "turn-cmp-agy-1",
        event: {
          type: "toolCallUpdated",
          itemId: "cmp-agy-tool-1",
          status: "completed",
          title: "已更新 3 个文件并通过 vitest",
          output: {
            terminal: {
              output: "✓ tests/otp-verify.spec.ts (4 tests) 28ms",
              exitCode: 0,
            },
          },
          locations: null,
        },
      },
      {
        taskId: "task-cmp-agy",
        seq: 5,
        ts: BASE_TS + 590_000,
        turnId: "turn-cmp-agy-1",
        event: {
          type: "messageDelta",
          itemId: "cmp-agy-msg-1",
          text: "### 方案一：独立模块化 OTP 校验\n\n已完成以下改动：\n1. **新增 `src/auth/otp.ts`**：实现 `verifyOtp(challenge, code, now)`，使用定长异或比较避免时序侧信道，并统一校验过期窗口。\n2. **更新 `src/auth/login.ts`**：在密码校验通过且 `user.otpEnabled` 时执行 OTP 校验，失败返回 `invalid_otp`。\n3. **补充 `tests/otp-verify.spec.ts`**：覆盖有效验证码、错误码、过期码与未开启 OTP 账号 4 个场景。",
        },
      },
      {
        taskId: "task-cmp-agy",
        seq: 6,
        ts: BASE_TS + 595_000,
        turnId: "turn-cmp-agy-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-cmp-agy-1",
          stopReason: "endTurn",
          usage: { input: 24180, output: 618, cached: 12400, reasoning: 210 },
          durationMs: 7850,
        },
      },
    ],
    "task-cmp-codex": [
      {
        taskId: "task-cmp-codex",
        seq: 1,
        ts: BASE_TS + 561_000,
        turnId: "turn-cmp-codex-1",
        event: {
          type: "turnStarted",
          turnId: "turn-cmp-codex-1",
          content: [
            {
              text: {
                text: "为登录流程补充 OTP 双因素校验，要求防时序攻击、覆盖过期场景并补充单元测试。",
              },
            },
          ],
        },
      },
      {
        taskId: "task-cmp-codex",
        seq: 2,
        ts: BASE_TS + 566_000,
        turnId: "turn-cmp-codex-1",
        event: {
          type: "reasoningDelta",
          itemId: "cmp-codex-thought-1",
          text: "分析现有 `login.ts` 接口：除了常量时间比对，还应对 6 位数字格式做前置正则校验并增加尝试次数防爆破保护。",
        },
      },
      {
        taskId: "task-cmp-codex",
        seq: 3,
        ts: BASE_TS + 576_000,
        turnId: "turn-cmp-codex-1",
        event: {
          type: "toolCallStarted",
          itemId: "cmp-codex-tool-1",
          kind: "execute",
          title: "pnpm test tests/otp-verify.spec.ts",
          input: { command: "pnpm test tests/otp-verify.spec.ts" },
          locations: [{ path: "src/auth/login.ts", line: 12 }],
        },
      },
      {
        taskId: "task-cmp-codex",
        seq: 4,
        ts: BASE_TS + 584_000,
        turnId: "turn-cmp-codex-1",
        event: {
          type: "toolCallUpdated",
          itemId: "cmp-codex-tool-1",
          status: "completed",
          title: "pnpm test tests/otp-verify.spec.ts",
          output: {
            terminal: {
              output: "PASS tests/otp-verify.spec.ts (5 passed)",
              exitCode: 0,
            },
          },
          locations: null,
        },
      },
      {
        taskId: "task-cmp-codex",
        seq: 5,
        ts: BASE_TS + 593_000,
        turnId: "turn-cmp-codex-1",
        event: {
          type: "messageDelta",
          itemId: "cmp-codex-msg-1",
          text: "### 方案二：防爆破 + 常量时间 OTP 校验\n\n采用更紧凑的改动面（仅改 2 个文件）：\n- **`src/auth/otp.ts`**：基于 `crypto.timingSafeEqual` 封装 `verifyOtpChallenge`，同时校验 6 位数字格式与 `expiresAt > now`。\n- **`src/auth/login.ts`**：引入单账号失败计数阈值保护，避免同一挑战码被暴力枚举，保持原有 `LoginResult` 返回契约不变。",
        },
      },
      {
        taskId: "task-cmp-codex",
        seq: 6,
        ts: BASE_TS + 598_000,
        turnId: "turn-cmp-codex-1",
        event: {
          type: "turnCompleted",
          turnId: "turn-cmp-codex-1",
          stopReason: "endTurn",
          usage: { input: 19840, output: 540, cached: 9200, reasoning: 310 },
          durationMs: 6920,
        },
      },
    ],
  };

  const diffsByTask: Record<string, TaskDiffStore> = {};
  if (toolHeavyDiff) {
    diffsByTask["task-idle-unread"] = {
      summaries: structuredClone(toolHeavyDiff.summaries),
      files: structuredClone(toolHeavyDiff.files),
      byTurn: {
        "turn-seed-idle-1": {
          summaries: structuredClone(toolHeavyDiff.summaries),
          files: structuredClone(toolHeavyDiff.files),
        },
      },
    };
    diffsByTask["task-cmp-agy"] = {
      summaries: structuredClone(toolHeavyDiff.summaries),
      files: structuredClone(toolHeavyDiff.files),
      byTurn: {
        "turn-cmp-agy-1": {
          summaries: structuredClone(toolHeavyDiff.summaries),
          files: structuredClone(toolHeavyDiff.files),
        },
      },
    };
  }
  const codexOtpNew = [
    'import { timingSafeEqual } from "node:crypto";',
    "",
    "export interface OtpChallenge {",
    "  userId: string;",
    "  code: string;",
    "  expiresAt: number;",
    "}",
    "",
    "export function verifyOtpChallenge(",
    "  challenge: OtpChallenge | null,",
    "  submitted: string | undefined,",
    "  now = Date.now(),",
    "): boolean {",
    "  if (!challenge || !submitted || challenge.expiresAt <= now) return false;",
    "  if (!/^\\d{6}$/.test(submitted)) return false;",
    '  const a = Buffer.from(challenge.code, "utf8");',
    '  const b = Buffer.from(submitted, "utf8");',
    "  return a.length === b.length && timingSafeEqual(a, b);",
    "}",
    "",
  ].join("\n");
  const codexLoginOld = [
    'import { verifyPassword } from "./password";',
    'import type { LoginRequest, LoginResult } from "./types";',
    "",
    "export async function login(req: LoginRequest): Promise<LoginResult> {",
    "  const user = await verifyPassword(req.username, req.password);",
    '  if (!user) return { ok: false, reason: "invalid_credentials" };',
    '  return { ok: true, userId: user.id, token: "tok_" + user.id };',
    "}",
    "",
  ].join("\n");
  const codexLoginNew = [
    'import { verifyOtpChallenge } from "./otp";',
    'import { verifyPassword } from "./password";',
    'import type { LoginRequest, LoginResult } from "./types";',
    "",
    "const failedOtpAttempts = new Map<string, number>();",
    "const MAX_OTP_ATTEMPTS = 5;",
    "",
    "export async function login(req: LoginRequest): Promise<LoginResult> {",
    "  const user = await verifyPassword(req.username, req.password);",
    '  if (!user) return { ok: false, reason: "invalid_credentials" };',
    "  if (user.otpEnabled) {",
    "    const tries = failedOtpAttempts.get(user.id) ?? 0;",
    "    if (tries >= MAX_OTP_ATTEMPTS || !verifyOtpChallenge(user.activeOtp, req.otpCode)) {",
    "      failedOtpAttempts.set(user.id, tries + 1);",
    '      return { ok: false, reason: "invalid_otp" };',
    "    }",
    "    failedOtpAttempts.delete(user.id);",
    "  }",
    '  return { ok: true, userId: user.id, token: "tok_" + user.id };',
    "}",
    "",
  ].join("\n");
  const codexCompareDiffs: TaskDiffStore = {
    summaries: [
      {
        path: "src/auth/otp.ts",
        change: "added",
        additions: 19,
        deletions: 0,
        binary: false,
      },
      {
        path: "src/auth/login.ts",
        change: "modified",
        additions: 12,
        deletions: 4,
        binary: false,
      },
    ],
    files: {
      "src/auth/otp.ts": {
        path: "src/auth/otp.ts",
        oldText: null,
        newText: codexOtpNew,
        unified: [
          "--- /dev/null",
          "+++ b/src/auth/otp.ts",
          "@@ -0,0 +1,19 @@",
          ...codexOtpNew
            .trimEnd()
            .split("\n")
            .map((line) => `+${line}`),
          "",
        ].join("\n"),
        binary: false,
      },
      "src/auth/login.ts": {
        path: "src/auth/login.ts",
        oldText: codexLoginOld,
        newText: codexLoginNew,
        unified: [
          "--- a/src/auth/login.ts",
          "+++ b/src/auth/login.ts",
          "@@ -1,8 +1,20 @@",
          '+import { verifyOtpChallenge } from "./otp";',
          ' import { verifyPassword } from "./password";',
          ' import type { LoginRequest, LoginResult } from "./types";',
          " ",
          "+const failedOtpAttempts = new Map<string, number>();",
          "+const MAX_OTP_ATTEMPTS = 5;",
          "+",
          " export async function login(req: LoginRequest): Promise<LoginResult> {",
          "   const user = await verifyPassword(req.username, req.password);",
          '   if (!user) return { ok: false, reason: "invalid_credentials" };',
          "+  if (user.otpEnabled) {",
          "+    const tries = failedOtpAttempts.get(user.id) ?? 0;",
          "+    if (tries >= MAX_OTP_ATTEMPTS || !verifyOtpChallenge(user.activeOtp, req.otpCode)) {",
          "+      failedOtpAttempts.set(user.id, tries + 1);",
          '+      return { ok: false, reason: "invalid_otp" };',
          "+    }",
          "+    failedOtpAttempts.delete(user.id);",
          "+  }",
          '   return { ok: true, userId: user.id, token: "tok_" + user.id };',
          " }",
          "",
        ].join("\n"),
        binary: false,
      },
    },
    byTurn: {},
  };
  codexCompareDiffs.byTurn["turn-cmp-codex-1"] = {
    summaries: structuredClone(codexCompareDiffs.summaries),
    files: structuredClone(codexCompareDiffs.files),
  };
  diffsByTask["task-cmp-codex"] = codexCompareDiffs;

  const comparisons: Comparison[] = [
    {
      id: "cmp-demo-otp",
      workspaceId: "ws-braid",
      title: "为登录流程补充 OTP 双因素校验",
      promptPreview:
        "为登录流程补充 OTP 双因素校验，要求防时序攻击、覆盖过期场景并补充单元测试。",
      baseBranch: "main",
      useWorktree: true,
      status: "active",
      winnerTaskId: null,
      entries: [
        {
          taskId: "task-cmp-agy",
          position: 0,
          label: "Antigravity (agy)",
        },
        {
          taskId: "task-cmp-codex",
          position: 1,
          label: "Codex",
        },
      ],
      createdAt: BASE_TS + 560_000,
      updatedAt: BASE_TS + 598_000,
    },
  ];
  if (cjkDiff) {
    diffsByTask["task-archived"] = {
      summaries: structuredClone(cjkDiff.summaries),
      files: structuredClone(cjkDiff.files),
      byTurn: {
        "turn-seed-arch-1": {
          summaries: structuredClone(cjkDiff.summaries),
          files: structuredClone(cjkDiff.files),
        },
      },
    };
  }

  const pendingApprovals: PendingApproval[] = [
    {
      taskId: "task-awaiting",
      taskTitle: "运行数据库迁移预检脚本",
      provider: "agy",
      requestId: "r-seed-1",
      title: "运行命令：node scripts/check-migration.mjs --dry-run",
      detail: "将在本地工作区以只读 dry-run 模式检查 12 个迁移脚本。",
      options: [
        { id: "allow", label: "Allow", kind: "allowOnce" },
        { id: "deny", label: "Deny", kind: "rejectOnce" },
      ],
      requestedAt: BASE_TS + 538_000,
    },
  ];

  const pendingQuestions: PendingQuestion[] = [
    {
      taskId: "task-questionnaire-agy",
      taskTitle: "确认发布策略与回归范围",
      provider: "agy",
      requestId: "call_ask_seed_1",
      itemId: "call_ask_seed_1",
      title: "确认发布与回归方案",
      mode: "promptReply",
      questions: [
        {
          id: "q1",
          header: "目标环境",
          prompt: "本次 v0.4.0 优先发布到哪个环境？",
          options: [
            {
              id: "opt_1",
              label: "Staging 预发环境",
              description: "先完整跑通回归验证与灰度监控，风险最低",
              recommended: true,
            },
            {
              id: "opt_2",
              label: "Canary 灰度集群",
              description: "面向 10% 内部开发者先行验证",
              recommended: false,
            },
            {
              id: "opt_3",
              label: "Production 生产环境",
              description: "直接全量发布到正式环境",
              recommended: false,
            },
          ],
          multiSelect: false,
          allowOther: true,
          isSecret: false,
        },
        {
          id: "q2",
          header: "回归验证",
          prompt: "上线前需要附带执行哪些自动化回归项？",
          options: [
            {
              id: "opt_1",
              label: "Rust 协议与离线集成测试",
              description: "覆盖 agy / Codex / Claude / Core",
              recommended: true,
            },
            {
              id: "opt_2",
              label: "前端 Vitest 与无障碍门禁",
              description: "包含 i18n 零泄漏与 axe 检查",
              recommended: false,
            },
            {
              id: "opt_3",
              label: "Edge 桌面端 UI 实机验收",
              description: "验证深浅主题与响应式布局",
              recommended: false,
            },
          ],
          multiSelect: true,
          allowOther: true,
          isSecret: false,
        },
      ],
      requestedAt: BASE_TS + 544_000,
    },
  ];

  const settings: Settings = {
    theme: "dark",
    density: "compact",
    fontSize: 13,
    enterToSend: true,
    defaultProvider: "agy",
    defaultApprovalPolicy: "ask",
    maxConcurrentTasks: 4,
    idleReclaimMinutes: 30,
    externalEditor: "code",
    rawLogRetentionDays: 14,
    locale: "zh-CN",
    onboarded: true,
    closeToTray: true,
    conversationDensity: "compact",
    defaultBoardView: "columns",
    defaultDiffMode: "unified",
    defaultUseWorktree: false,
    defaultMergeStrategy: "noFf",
    autoCheckUpdates: true,
    defaultModel: null,
    defaultEffort: null,
    worktreeRoot: null,
    customShortcuts: {},
  };

  return {
    providers,
    modelsByProvider,
    modesByProvider,
    usageByProvider,
    commands,
    commandsByProvider,
    externalSessions: [
      [
        "kimi",
        "kimi-history-1",
        "kimi",
        "检查 Kimi 历史回放",
        workspaces[0]?.path,
        null,
        4,
      ],
      [
        "kimi",
        "kimi-history-2",
        "kimi",
        "整理 Kimi 会话同步边界",
        workspaces[1]?.path,
        null,
        18,
      ],
      [
        "claude",
        "claude-history-1",
        "claude",
        "排查 Claude 流式限额事件与重连恢复",
        workspaces[0]?.path,
        "claude-sonnet-4-5",
        12,
      ],
      [
        "claude",
        "claude-history-2",
        "claude",
        "验证中文目录历史导入与续聊",
        workspaces[1]?.path,
        "claude-opus-4-5",
        45,
      ],
      [
        "agy",
        "desktop:agy-desktop-1",
        "antigravity-desktop",
        "排查 Antigravity 桌面版历史续聊链路",
        workspaces[0]?.path,
        "gemini-4-neon",
        5,
      ],
      [
        "agy",
        "agy-history-1",
        "antigravity-cli",
        "梳理工作区的导入与切换流程",
        workspaces[0]?.path,
        "gemini-4-neon",
        8,
      ],
      [
        "codex",
        "codex-history-1",
        "codex",
        "补齐 Windows 中文路径的回归用例",
        workspaces[0]?.path,
        "gpt-5.4",
        27,
      ],
      [
        "agy",
        "agy-session-seed-1",
        "antigravity-cli",
        "登录流程补充 OTP 校验",
        workspaces[0]?.path,
        "gemini-4-neon",
        64,
      ],
      [
        "agy",
        "desktop:agy-desktop-2",
        "antigravity-desktop",
        "评审双栏看板响应式断点设计",
        workspaces[1]?.path,
        "gemini-4-hydrogen",
        112,
      ],
      [
        "codex",
        "codex-history-2",
        "codex",
        "整理会话存储与索引说明",
        workspaces[1]?.path,
        "gpt-5.4",
        156,
      ],
      [
        "agy",
        "agy-history-2",
        "antigravity-cli",
        "检查导出预览的样式与换行",
        "D:/proj/文档工作台",
        "gemini-4-neon",
        370,
      ],
      [
        "codex",
        "codex-history-3",
        "codex",
        "记录本地开发环境的启动步骤",
        null,
        null,
        1510,
      ],
    ].map(([provider, id, source, title, cwd, model, minutes]) => ({
      provider: String(provider),
      providerSessionId: String(id),
      source: String(source),
      title: String(title),
      cwd: typeof cwd === "string" ? cwd : null,
      model: typeof model === "string" ? model : null,
      updatedAt: Date.now() - Number(minutes) * 60_000,
      alreadyImportedTaskId: null,
      matchedWorkspaceId: null,
    })),
    workspaces,
    workspaceBranches,
    workspaceFiles,
    fileContents,
    tasks,
    eventsByTask,
    diffsByTask,
    comparisons,
    pendingApprovals,
    pendingQuestions,
    settings,
  };
}
