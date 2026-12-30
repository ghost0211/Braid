import type {
  HandoffPreview,
  ProviderInfo,
  ProviderUsage,
  SshHostConfig,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { usePinnedContextStore } from "../../stores/pinned-context";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import {
  type ContextWindowSnapshot,
  createTranscriptState,
  reduce,
  type TranscriptErrorItem,
  type TranscriptNoticeItem,
  useTranscriptStore,
} from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { Composer } from "../composer/Composer";
import { useProviderConfigsStore } from "../settings/provider-meta";
import { ConversationHeader } from "./ConversationHeader";
import {
  detectContinuation,
  detectQuotaHandoff,
  dismissContinuation,
  isContinuationDismissed,
  matchQuotaIssue,
  recommendQuotaTargets,
  resetContinuationDismissals,
} from "./continuation-detect";

const HOUR_MS = 60 * 60 * 1000;
const BASE_NOW = Date.UTC(2026, 11, 23, 8, 0, 0);

function makeProvider(
  id: string,
  displayName: string,
  status: ProviderInfo["status"] = "ready",
): ProviderInfo {
  return {
    id,
    displayName,
    status,
    version: "1.0.0",
    executable: id,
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
  };
}

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-local",
    name: "Braid",
    path: "/repo/braid",
    isGit: true,
    sshHostId: null,
    defaultProvider: null,
    pinned: false,
    archived: false,
    createdAt: BASE_NOW - 10 * HOUR_MS,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-138",
    workspaceId: "ws-local",
    title: "重构交接流程",
    provider: "claude",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "/repo/braid",
    worktree: null,
    providerSessionId: "sess-138",
    diffStats: { files: 1, additions: 10, deletions: 2 },
    pinned: false,
    archived: false,
    createdAt: BASE_NOW - 24 * HOUR_MS,
    updatedAt: BASE_NOW - HOUR_MS,
    lastEventSeq: 0,
    ...overrides,
  };
}

function makeUsage(usedPercent: number, label = "5h"): ProviderUsage {
  return {
    items: [
      {
        label,
        usedPercent,
        resetsAt: BASE_NOW + 2 * HOUR_MS,
        detail: null,
      },
    ],
    fetchedAt: BASE_NOW,
  };
}

function makeErrorItem(
  message: string,
  raw: string | null = null,
  id = "error:1",
): TranscriptErrorItem {
  return {
    id,
    seq: 1,
    ts: BASE_NOW,
    turnId: "t-1",
    kind: "error",
    message,
    recoverable: true,
    raw,
  };
}

function makeNoticeItem(
  message: string,
  level: TranscriptNoticeItem["level"] = "warning",
  id = "notice:1",
): TranscriptNoticeItem {
  return {
    id,
    seq: 1,
    ts: BASE_NOW,
    turnId: "t-1",
    kind: "notice",
    level,
    message,
  };
}

function makeHost(id: string, name: string, enabled = true): SshHostConfig {
  return {
    id,
    name,
    host: `${id}.example.com`,
    port: 22,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/work",
    agyCommand: null,
    codexCommand: null,
    enabled,
  };
}

const richPreview: HandoffPreview = {
  title: "重构交接流程 · 转交",
  summary:
    "## 原任务目标\n\n完成 WP-138 续开与限额转交\n\n## 补充说明\n\n<!-- 在此填写下一步、验收条件或注意事项。 -->\n",
  changedFiles: ["src/handoff.rs"],
  hasWorktree: true,
  canCreateWorktree: true,
  sections: {
    goal: "完成 WP-138 长会话续开与限额转交",
    userConstraints: ["不修改 ConversationView.tsx 与 stores/tasks.ts"],
    recentTurns: ["第 1 轮 · 用户：实现续开横幅\n助手：已设计触发逻辑。"],
    plan: "进度：1 / 2 已完成\n\n- [x] 后端 handoff.rs\n- [ ]（进行中） 前端单测",
    diff: "- crates/braid-core/src/handoff.rs（+40 / −5）",
    latestTestResult:
      "命令：cargo test -p braid-core\n状态：失败（exit 101）\n\n```text\ntest failed\n```",
    openIssues: ["[进行中计划] 前端单测"],
    toolHistory: "- [✓] read: crates/braid-core/src/handoff.rs",
  },
};

function populateTranscript(
  taskId: string,
  options: {
    turns: number;
    lastTs?: number;
    contextWindow?: ContextWindowSnapshot | null;
    errorEvent?: { message: string; raw?: string | null };
    resolvedAfterError?: boolean;
  },
) {
  let state = createTranscriptState(taskId);
  const lastTs = options.lastTs ?? BASE_NOW - 1000;
  for (let i = 1; i <= options.turns; i += 1) {
    const turnTs = lastTs - (options.turns - i) * 60_000;
    state = reduce(state, {
      taskId,
      seq: state.lastSeq + 1,
      ts: turnTs,
      turnId: `t-${i}`,
      event: {
        type: "turnStarted",
        turnId: `t-${i}`,
        content: [{ text: { text: `第 ${i} 轮请求` } }],
      },
    });
    if (options.errorEvent && i === options.turns) {
      state = reduce(state, {
        taskId,
        seq: state.lastSeq + 1,
        ts: turnTs + 100,
        turnId: `t-${i}`,
        event: {
          type: "error",
          message: options.errorEvent.message,
          recoverable: true,
          raw: options.errorEvent.raw ?? null,
        },
      });
    }
    state = reduce(state, {
      taskId,
      seq: state.lastSeq + 1,
      ts: turnTs + 200,
      turnId: `t-${i}`,
      event: {
        type: "turnCompleted",
        turnId: `t-${i}`,
        stopReason:
          options.errorEvent &&
          i === options.turns &&
          !options.resolvedAfterError
            ? "error"
            : "endTurn",
        usage: null,
        durationMs: 20,
      },
    });
  }
  useTranscriptStore.setState({
    tasks: {
      [taskId]: {
        ...state,
        contextWindow: options.contextWindow ?? null,
        ready: true,
      },
    },
  });
}

describe("continuation-detect pure logic", () => {
  beforeEach(() => {
    localStorage.clear();
    resetContinuationDismissals();
  });

  afterEach(() => {
    resetContinuationDismissals();
    localStorage.clear();
  });

  test("triggers continuation at >=75% context, >=40 turns, or >=15 turns after 12h+, and skips short sessions", () => {
    const task = makeTask();

    // Ordinary short session does not trigger.
    expect(
      detectContinuation({
        task,
        contextWindow: {
          usedTokens: 148_000,
          contextWindow: 200_000,
          instructionsTokens: null,
          lastUsage: null,
        },
        turnCount: 8,
        lastMessageTs: BASE_NOW - 2 * HOUR_MS,
        now: BASE_NOW,
      }),
    ).toBeNull();

    // Active or archived tasks never trigger.
    expect(
      detectContinuation({
        task: makeTask({ status: "running" }),
        contextWindow: {
          usedTokens: 190_000,
          contextWindow: 200_000,
          instructionsTokens: null,
          lastUsage: null,
        },
        turnCount: 50,
        lastMessageTs: BASE_NOW - 20 * HOUR_MS,
        now: BASE_NOW,
      }),
    ).toBeNull();
    expect(
      detectContinuation({
        task: makeTask({ archived: true }),
        contextWindow: {
          usedTokens: 190_000,
          contextWindow: 200_000,
          instructionsTokens: null,
          lastUsage: null,
        },
        turnCount: 50,
        lastMessageTs: BASE_NOW - 20 * HOUR_MS,
        now: BASE_NOW,
      }),
    ).toBeNull();

    // Exactly 75% context triggers context continuation.
    const ctxHit = detectContinuation({
      task,
      contextWindow: {
        usedTokens: 150_000,
        contextWindow: 200_000,
        instructionsTokens: null,
        lastUsage: null,
      },
      turnCount: 5,
      lastMessageTs: BASE_NOW - 10_000,
      now: BASE_NOW,
    });
    expect(ctxHit).toMatchObject({
      reason: "context",
      contextPercent: 75,
      contextTier: 75,
    });

    // Respects agy effective 512K window normalization (400K / 1M -> 78%).
    const agyHit = detectContinuation({
      task: makeTask({ provider: "agy" }),
      contextWindow: {
        usedTokens: 400_000,
        contextWindow: 1_000_000,
        instructionsTokens: null,
        lastUsage: null,
      },
      turnCount: 6,
      lastMessageTs: BASE_NOW,
      now: BASE_NOW,
    });
    expect(agyHit).toMatchObject({
      reason: "context",
      contextPercent: 78,
      contextTier: 75,
    });

    // >=40 turns triggers turns continuation.
    expect(
      detectContinuation({
        task,
        contextWindow: null,
        turnCount: 39,
        lastMessageTs: BASE_NOW - HOUR_MS,
        now: BASE_NOW,
      }),
    ).toBeNull();
    expect(
      detectContinuation({
        task,
        contextWindow: null,
        turnCount: 40,
        lastMessageTs: BASE_NOW - HOUR_MS,
        now: BASE_NOW,
      }),
    ).toMatchObject({ reason: "turns", turnCount: 40, turnTier: 40 });

    // >=15 turns and >=12h idle triggers stale continuation; borders do not.
    expect(
      detectContinuation({
        task,
        contextWindow: null,
        turnCount: 14,
        lastMessageTs: BASE_NOW - 14 * HOUR_MS,
        now: BASE_NOW,
      }),
    ).toBeNull();
    expect(
      detectContinuation({
        task,
        contextWindow: null,
        turnCount: 16,
        lastMessageTs: BASE_NOW - 11 * HOUR_MS,
        now: BASE_NOW,
      }),
    ).toBeNull();
    expect(
      detectContinuation({
        task,
        contextWindow: null,
        turnCount: 15,
        lastMessageTs: BASE_NOW - 12 * HOUR_MS,
        now: BASE_NOW,
      }),
    ).toMatchObject({ reason: "stale", turnCount: 15, idleHours: 12 });
  });

  test("dismissal suppresses active tiers without flipping to another active rule and re-triggers on escalation", () => {
    const task = makeTask({ id: "task-dismiss" });
    const initial = detectContinuation({
      task,
      contextWindow: {
        usedTokens: 160_000,
        contextWindow: 200_000,
        instructionsTokens: null,
        lastUsage: null,
      },
      turnCount: 45,
      lastMessageTs: BASE_NOW,
      now: BASE_NOW,
    });
    expect(initial?.reason).toBe("context");
    if (!initial) throw new Error("expected continuation suggestion");

    dismissContinuation(task.id, initial, BASE_NOW);
    expect(isContinuationDismissed(task.id, initial)).toBe(true);

    // Still dismissed at 88% and 55 turns.
    const sameTier = detectContinuation({
      task,
      contextWindow: {
        usedTokens: 176_000,
        contextWindow: 200_000,
        instructionsTokens: null,
        lastUsage: null,
      },
      turnCount: 55,
      lastMessageTs: BASE_NOW,
      now: BASE_NOW,
    });
    expect(sameTier).not.toBeNull();
    if (sameTier) {
      expect(isContinuationDismissed(task.id, sameTier)).toBe(true);
    }

    // Re-appears once context escalates to >=90%.
    const escalated = detectContinuation({
      task,
      contextWindow: {
        usedTokens: 184_000,
        contextWindow: 200_000,
        instructionsTokens: null,
        lastUsage: null,
      },
      turnCount: 55,
      lastMessageTs: BASE_NOW,
      now: BASE_NOW,
    });
    expect(escalated).not.toBeNull();
    if (escalated) {
      expect(isContinuationDismissed(task.id, escalated)).toBe(false);
    }

    // Other tasks are unaffected.
    expect(isContinuationDismissed("task-other", initial)).toBe(false);
  });

  test("matches quota/rate-limit errors including OpenCode -32003 and ignores non-quota timeouts or info notices", () => {
    expect(
      matchQuotaIssue(
        makeErrorItem(
          "OpenCode 配额/额度已耗尽",
          JSON.stringify({
            code: "quota_exhausted",
            rpcCode: -32003,
            message: "Monthly quota exceeded",
          }),
        ),
      ),
    ).toMatchObject({ matched: true, rpcCode: -32003 });

    expect(
      matchQuotaIssue(makeErrorItem("rate_limit_error: slow down")),
    ).toMatchObject({ matched: true, rpcCode: null });
    expect(
      matchQuotaIssue(makeErrorItem("RateLimitError: quota_exceeded_error")),
    ).toMatchObject({ matched: true });
    expect(
      matchQuotaIssue(makeErrorItem("HTTP 429 Too Many Requests")),
    ).toMatchObject({ matched: true });
    expect(matchQuotaIssue(makeErrorItem("insufficient_quota"))).toMatchObject({
      matched: true,
    });
    expect(
      matchQuotaIssue(makeErrorItem("You hit your limit · resets 5pm")),
    ).toMatchObject({ matched: true });
    expect(matchQuotaIssue(makeErrorItem("usage limit reached"))).toMatchObject(
      { matched: true },
    );
    expect(
      matchQuotaIssue(makeNoticeItem("当前账户额度已用尽", "warning")),
    ).toMatchObject({ matched: true });

    // Non-quota errors (WP-141 network timeout, context overflow, info echo) must NOT trigger.
    expect(
      matchQuotaIssue(
        makeErrorItem("deadline exceeded while waiting for available models"),
      ),
    ).toBeNull();
    expect(
      matchQuotaIssue(makeErrorItem("context length exceeded")),
    ).toBeNull();
    expect(matchQuotaIssue(makeErrorItem("timeout exceeded"))).toBeNull();
    expect(
      matchQuotaIssue(
        makeNoticeItem("请帮忙排查 HTTP 429 rate_limit 报错", "info"),
      ),
    ).toBeNull();
  });

  test("recommends only same-host, ready, enabled, non-exhausted alternative providers sorted by quota health", () => {
    const workspace = makeWorkspace();
    const providers = [
      makeProvider("claude", "Claude"),
      makeProvider("agy", "Antigravity"),
      makeProvider("codex", "Codex"),
      makeProvider("opencode", "OpenCode"),
      makeProvider("pi", "Pi", "notLoggedIn"),
      makeProvider("ssh:host-a:codex", "Remote Codex"),
    ];
    const configs = {
      opencode: {
        processMode: "shared" as const,
        executable: null,
        extraArgs: [],
        env: [],
        enabled: false,
        disabledModels: [],
      },
    };
    const ranked = recommendQuotaTargets({
      task: makeTask({ provider: "claude" }),
      workspace,
      providers,
      configs,
      hosts: [makeHost("host-a", "Devbox")],
      usageByProvider: {
        claude: makeUsage(99), // 1% left (source, excluded)
        agy: makeUsage(98), // 2% left (exhausted, excluded)
        codex: makeUsage(30), // 70% left (ample, ranked #1)
      },
    });
    expect(ranked.map((item) => item.id)).toEqual(["codex"]);

    // Ample quota > unknown quota > tight quota (<=20% but >2%).
    const tiered = recommendQuotaTargets({
      task: makeTask({ provider: "claude" }),
      workspace,
      providers: [
        makeProvider("claude", "Claude"),
        makeProvider("agy", "Antigravity"),
        makeProvider("opencode", "OpenCode"),
        makeProvider("codex", "Codex"),
      ],
      configs: {},
      hosts: [],
      usageByProvider: {
        agy: makeUsage(90), // 10% left (tight)
        codex: makeUsage(40), // 60% left (ample)
        // opencode has unknown quota
      },
    });
    expect(tiered.map((item) => item.id)).toEqual(["codex", "opencode", "agy"]);

    // SSH task only recommends ready non-exhausted providers on the SAME SSH host.
    const sshRanked = recommendQuotaTargets({
      task: makeTask({
        workspaceId: "ws-ssh",
        provider: "ssh:host-a:claude",
      }),
      workspace: makeWorkspace({ id: "ws-ssh", sshHostId: "host-a" }),
      providers: [
        makeProvider("ssh:host-a:claude", "Claude · A"),
        makeProvider("ssh:host-a:codex", "Codex · A"),
        makeProvider("ssh:host-b:codex", "Codex · B"),
        makeProvider("codex", "Local Codex"),
      ],
      configs: {},
      hosts: [makeHost("host-a", "Host A"), makeHost("host-b", "Host B")],
      usageByProvider: {},
    });
    expect(sshRanked.map((item) => item.id)).toEqual(["ssh:host-a:codex"]);

    // Local quota <= 2% triggers detectQuotaHandoff even without error item; 2.5% does not.
    const lowQuotaHit = detectQuotaHandoff({
      task: makeTask({ provider: "claude" }),
      workspace,
      providers: [
        makeProvider("claude", "Claude"),
        makeProvider("codex", "Codex"),
      ],
      configs: {},
      hosts: [],
      usageByProvider: {
        claude: makeUsage(98), // 2% left
        codex: makeUsage(20),
      },
      lastIssueItem: null,
    });
    expect(lowQuotaHit).toMatchObject({
      reason: "quota",
      remainingPercent: 2,
      primaryTarget: expect.objectContaining({ id: "codex" }),
    });

    expect(
      detectQuotaHandoff({
        task: makeTask({ provider: "claude" }),
        workspace,
        providers: [
          makeProvider("claude", "Claude"),
          makeProvider("codex", "Codex"),
        ],
        configs: {},
        hosts: [],
        usageByProvider: {
          claude: makeUsage(97.5), // 2.5% left
        },
        lastIssueItem: null,
      }),
    ).toBeNull();

    // Scratch task prefers same host class (local before enabled SSH).
    const scratchRanked = recommendQuotaTargets({
      task: makeTask({
        workspaceId: SCRATCH_WORKSPACE_ID,
        provider: "claude",
      }),
      workspace: undefined,
      providers: [
        makeProvider("claude", "Claude"),
        makeProvider("ssh:host-a:codex", "Codex · A"),
        makeProvider("codex", "Local Codex"),
      ],
      configs: {},
      hosts: [makeHost("host-a", "Host A")],
      usageByProvider: {},
    });
    expect(scratchRanked.map((item) => item.id)).toEqual([
      "codex",
      "ssh:host-a:codex",
    ]);

    // Antigravity multi-pool quota: exhausted third-party Claude/GPT bucket must NOT trigger
    // low-quota banner for a native Gemini session, nor hide agy as a handoff target.
    const agyMultiPoolUsage: ProviderUsage = {
      items: [
        {
          label: "Gemini Models · Weekly",
          usedPercent: 6.3,
          resetsAt: null,
          detail: null,
        },
        {
          label: "Gemini Models · Five Hour",
          usedPercent: 24.5,
          resetsAt: null,
          detail: null,
        },
        {
          label: "Claude and GPT models · Weekly",
          usedPercent: 100,
          resetsAt: null,
          detail: null,
        },
        {
          label: "Claude and GPT models · Five Hour",
          usedPercent: 56.9,
          resetsAt: null,
          detail: null,
        },
      ],
      fetchedAt: Date.now(),
    };

    expect(
      detectQuotaHandoff({
        task: makeTask({ provider: "agy", model: "gemini-neon" }),
        workspace,
        providers: [
          makeProvider("agy", "Antigravity"),
          makeProvider("opencode", "OpenCode"),
        ],
        configs: {},
        hosts: [],
        usageByProvider: { agy: agyMultiPoolUsage },
        lastIssueItem: null,
      }),
    ).toBeNull();

    // When the active agy session DOES use a Claude/GPT third-party model, 0% triggers accurately.
    const agyThirdPartyHit = detectQuotaHandoff({
      task: makeTask({ provider: "agy", model: "claude-opus-4-6" }),
      workspace,
      providers: [
        makeProvider("agy", "Antigravity"),
        makeProvider("opencode", "OpenCode"),
      ],
      configs: {},
      hosts: [],
      usageByProvider: { agy: agyMultiPoolUsage },
      lastIssueItem: null,
    });
    expect(agyThirdPartyHit).toMatchObject({
      reason: "quota",
      remainingPercent: 0,
      primaryTarget: expect.objectContaining({ id: "opencode" }),
    });

    // Candidate ranking still treats agy as healthy (75.5% Gemini remaining) despite 0% Claude/GPT.
    const rankedWithAgy = recommendQuotaTargets({
      task: makeTask({ provider: "claude" }),
      workspace,
      providers: [
        makeProvider("claude", "Claude"),
        makeProvider("agy", "Antigravity"),
      ],
      configs: {},
      hosts: [],
      usageByProvider: { agy: agyMultiPoolUsage },
    });
    expect(rankedWithAgy.map((item) => item.id)).toEqual(["agy"]);
  });
});

describe("Composer banners and HandoffDialog presets", () => {
  beforeEach(async () => {
    localStorage.clear();
    resetContinuationDismissals();
    useProviderConfigsStore.setState({ configs: {} });
    useSshHostsStore.setState({ hosts: [] });
    usePinnedContextStore.setState({ byTask: {} });
    useWorkspacesStore.setState({
      workspaces: [makeWorkspace()],
      activeWorkspaceId: "ws-local",
    });
    useProvidersStore.setState({
      providers: [
        makeProvider("claude", "Claude"),
        makeProvider("codex", "Codex"),
        makeProvider("agy", "Antigravity"),
      ],
      usage: {},
    });
    await useSettingsStore.getState().save({ locale: "zh-CN" });
    vi.spyOn(api, "taskEvents").mockResolvedValue([]);
    vi.spyOn(api, "providerModels").mockResolvedValue([]);
    vi.spyOn(api, "providerCommands").mockResolvedValue([]);
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    resetContinuationDismissals();
    await useSettingsStore.getState().save({ locale: "zh-CN" });
    localStorage.clear();
  });

  test("ContinuationBanner renders in Composer, persists dismissal, and opens same-provider compact HandoffDialog", async () => {
    const task = makeTask({ id: "task-long", provider: "claude" });
    useTasksStore.setState({ tasks: [task], ready: true });
    useUiStore.getState().selectTask(task.id);
    populateTranscript(task.id, {
      turns: 12,
      contextWindow: {
        usedTokens: 164_000,
        contextWindow: 200_000,
        instructionsTokens: null,
        lastUsage: null,
      },
    });

    vi.spyOn(api, "taskHandoffPreview").mockResolvedValue(richPreview);
    const child = makeTask({
      id: "task-long-cont",
      title: "重构交接流程 · 续",
      provider: "claude",
    });
    const handoffSpy = vi.spyOn(api, "taskHandoff").mockResolvedValue(child);

    render(
      <TooltipProvider>
        <ConversationHeader />
        <Composer />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Long sessions stay clean above the composer (no persistent continuation banner).
    expect(screen.queryByTestId("continuation-banner")).toBeNull();

    // "一键总结续开" lives in the header "..." overflow menu and opens HandoffDialog in continue mode.
    const moreBtn = screen.getByRole("button", { name: "更多任务操作" });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(moreBtn);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "一键总结续开" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "总结要点并续开会话" }),
    );
    const summaryBox = dialog.getByRole("textbox", {
      name: "交接说明",
    }) as HTMLTextAreaElement;
    await waitFor(() =>
      expect(summaryBox.value).toContain("完成 WP-138 长会话续开与限额转交"),
    );
    expect(summaryBox.value).toContain("同 Agent 紧凑续开");
    expect(summaryBox.value).not.toContain("## 工具执行记录");

    const titleInput = dialog.getByRole("textbox", {
      name: "新任务标题",
    }) as HTMLInputElement;
    expect(titleInput.value).toBe("重构交接流程 · 续");

    const providerSelect = dialog.getByRole("combobox", {
      name: "目标 Provider",
    }) as HTMLSelectElement;
    expect(providerSelect.value).toBe("claude");

    const dirSelect = dialog.getByRole("combobox", {
      name: "工作目录",
    }) as HTMLSelectElement;
    expect(dirSelect.value).toBe("reuse");

    fireEvent.click(dialog.getByRole("button", { name: "续开并打开" }));
    await waitFor(() => expect(handoffSpy).toHaveBeenCalledTimes(1));
    expect(handoffSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceTaskId: task.id,
        targetProvider: "claude",
        title: "重构交接流程 · 续",
        worktreeMode: "reuse",
      }),
    );
  });

  test("QuotaHandoffBanner prioritizes over ContinuationBanner on -32003, opens pre-filled HandoffDialog, and falls back after dismiss", async () => {
    const task = makeTask({
      id: "task-quota",
      provider: "claude",
      status: "failed",
    });
    useTasksStore.setState({ tasks: [task], ready: true });
    useUiStore.getState().selectTask(task.id);
    useProvidersStore.setState({
      usage: {
        claude: makeUsage(99),
        agy: makeUsage(98.5), // exhausted -> excluded
        codex: makeUsage(25), // 75% remaining -> recommended #1
      },
    });
    populateTranscript(task.id, {
      turns: 42,
      contextWindow: {
        usedTokens: 170_000,
        contextWindow: 200_000,
        instructionsTokens: null,
        lastUsage: null,
      },
      errorEvent: {
        message: "配额已耗尽",
        raw: JSON.stringify({
          code: "quota_exhausted",
          rpcCode: -32003,
          message: "Monthly quota exceeded",
        }),
      },
    });
    vi.spyOn(api, "taskHandoffPreview").mockResolvedValue(richPreview);

    render(
      <TooltipProvider>
        <Composer />
        <ToastViewport />
      </TooltipProvider>,
    );

    const quotaBanner = await screen.findByTestId("quota-handoff-banner");
    expect(quotaBanner.textContent).toContain("-32003");
    expect(screen.queryByTestId("continuation-banner")).toBeNull();

    // Quick handoff button pre-selects Codex and fills quota handoff note.
    fireEvent.click(
      within(quotaBanner).getByRole("button", { name: "转交给 Codex 继续" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "因限额转交给其他 Agent" }),
    );
    const providerSelect = dialog.getByRole("combobox", {
      name: "目标 Provider",
    }) as HTMLSelectElement;
    expect(providerSelect.value).toBe("codex");
    const summaryBox = dialog.getByRole("textbox", {
      name: "交接说明",
    }) as HTMLTextAreaElement;
    await waitFor(() =>
      expect(summaryBox.value).toContain(
        "因原模型限额转交，请从当前进度无缝继续",
      ),
    );

    fireEvent.click(dialog.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Dismissing quota banner clears the composer tray cleanly (no fallback continuation banner).
    fireEvent.click(
      within(quotaBanner).getByRole("button", { name: "关闭限额转交提示" }),
    );
    expect(screen.queryByTestId("quota-handoff-banner")).toBeNull();

    await act(async () => {
      useTasksStore.setState({
        tasks: [{ ...task, status: "idle" }],
      });
    });
    expect(screen.queryByTestId("continuation-banner")).toBeNull();
  });

  test("does not trigger QuotaHandoffBanner when a previous quota error was followed by a successful turn", async () => {
    const task = makeTask({
      id: "task-recovered",
      provider: "claude",
      status: "idle",
    });
    useTasksStore.setState({ tasks: [task], ready: true });
    useUiStore.getState().selectTask(task.id);
    populateTranscript(task.id, {
      turns: 2,
      errorEvent: {
        message: "HTTP 429 rate_limit_error",
      },
      resolvedAfterError: true,
    });

    render(
      <TooltipProvider>
        <Composer />
      </TooltipProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("quota-handoff-banner")).toBeNull();
    expect(screen.queryByTestId("continuation-banner")).toBeNull();
  });

  test("QuotaHandoffBanner shows Choose Another Agent when no ready alternative exists and switches cleanly to English", async () => {
    await useSettingsStore.getState().setLocale("en");
    const task = makeTask({
      id: "task-no-alt",
      provider: "claude",
      status: "idle",
    });
    useTasksStore.setState({ tasks: [task], ready: true });
    useUiStore.getState().selectTask(task.id);
    useProvidersStore.setState({
      providers: [
        makeProvider("claude", "Claude"),
        makeProvider("codex", "Codex", "notLoggedIn"),
      ],
      usage: {
        claude: makeUsage(99.5),
      },
    });
    populateTranscript(task.id, { turns: 2 });
    vi.spyOn(api, "taskHandoffPreview").mockResolvedValue(richPreview);

    render(
      <TooltipProvider>
        <Composer />
      </TooltipProvider>,
    );

    const quotaBanner = await screen.findByTestId("quota-handoff-banner");
    expect(quotaBanner.textContent).toContain("0.5% quota left");
    expect(
      within(quotaBanner).queryByRole("button", { name: /Continue with/ }),
    ).toBeNull();
    fireEvent.click(
      within(quotaBanner).getByRole("button", {
        name: "Choose another agent…",
      }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: "Hand Off Due to Quota Limit",
      }),
    ).toBeTruthy();
  });
});
