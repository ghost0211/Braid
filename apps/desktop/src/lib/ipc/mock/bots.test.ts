import {
  BOT_EMPTY_MEMORY_REVISION,
  BOT_LIMITS,
  BOT_PLAN_SCHEMA_VERSION,
  type BotProfile,
  type BotRun,
  type BotSaveInput,
  type SshHostConfig,
} from "@braid/protocol-ts";
import { describe, expect, test, vi } from "vitest";
import { createMockApi } from "../mock";
import {
  createMockBotsModule,
  DEFAULT_BOT_ASYNC_TRANSITION_DELAY_MS,
  sha256Hex,
  utf8ByteLength,
} from "./bots";
import { createSeedState } from "./seed";

const rawBotFixtures = import.meta.glob<string>(
  "../../../../../../fixtures/bots/**/*.json",
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
);

function makeBotSaveInput(overrides?: Partial<BotSaveInput>): BotSaveInput {
  return {
    id: null,
    expectedRevision: null,
    name: "交接检查员",
    avatar: "clipboardCheck",
    purpose: "核对工作包交接证据与测试记录",
    rules: "1. 不改 STATUS.md\n2. 未运行脚本不标通过",
    workspaceId: "ws-braid",
    coordinator: {
      key: "coordinator",
      label: "协调 Agent",
      provider: "agy",
      model: "gemini-4-neon",
      effort: "high",
    },
    workers: [
      {
        key: "reviewer",
        label: "任务卡核对",
        provider: "codex",
        model: "gpt-5.3-codex",
        effort: "high",
      },
      {
        key: "tester",
        label: "测试核对",
        provider: "mock",
        model: "mock-fast",
        effort: "medium",
      },
    ],
    limits: {
      maxWorkers: 3,
      maxParallel: 2,
      timeoutMinutes: 30,
      dailySteps: 20,
      dailyTokens: null,
    },
    enabled: true,
    archived: false,
    ...overrides,
  };
}

describe("WP-154 shared Bot fixtures & frozen TS constants", () => {
  test("exported TS constants match frozen v1.66 values and sha256 matches empty revision", () => {
    expect(BOT_PLAN_SCHEMA_VERSION).toBe(1);
    expect(BOT_EMPTY_MEMORY_REVISION).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("")).toBe(BOT_EMPTY_MEMORY_REVISION);
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(BOT_LIMITS).toMatchObject({
      defaultMaxWorkers: 3,
      maxWorkersLimit: 4,
      defaultMaxParallel: 2,
      maxParallelLimit: 4,
      defaultTimeoutMinutes: 30,
      defaultDailySteps: 20,
      maxMemoryBytes: 16 * 1024,
      maxPlanJsonBytes: 32 * 1024,
      maxPlanItemPromptBytes: 4 * 1024,
      maxGoalBytes: 8 * 1024,
      maxSummaryBytes: 2 * 1024,
      runListDefaultLimit: 20,
      runListMaxLimit: 100,
    });
  });

  test("all shared fixtures under fixtures/bots/**/*.json parse cleanly", () => {
    const entries = Object.entries(rawBotFixtures);
    expect(entries.length).toBeGreaterThanOrEqual(13);

    const runEntries = entries.filter(([path]) => path.includes("/runs/"));
    expect(runEntries).toHaveLength(9);
    for (const [, raw] of runEntries) {
      const run = JSON.parse(raw) as BotRun;
      expect(typeof run.id).toBe("string");
      expect(typeof run.baseCommit).toBe("string");
      if (run.result) {
        expect(run.result.verificationStatus).toBe("unverified");
        expect(run.result.hasVerificationEvidence).toBe(false);
        expect(run.acceptedAt ?? null).toBeNull();
      }
    }

    const profileEntry = entries.find(([path]) =>
      path.endsWith("/handoff-inspector.json"),
    );
    expect(profileEntry).toBeDefined();
    const profile = JSON.parse(profileEntry?.[1] ?? "{}") as BotProfile;
    expect(profile.name).toBe("交接检查员");
    expect(profile.workers).toHaveLength(2);
  });
});

describe("WP-154 resettable in-memory Bot mock", () => {
  test("isolates state across fresh createMockApi instances and never leaks memory body in botList", async () => {
    const apiA = createMockApi();
    const apiB = createMockApi();

    const listA = await apiA.botList();
    expect(listA).toHaveLength(1);
    expect(listA[0].name).toBe("交接检查员");
    expect("markdown" in listA[0]).toBe(false);
    expect("rules" in listA[0]).toBe(false);
    expect(listA[0].memoryRevision).toHaveLength(64);
    expect(listA[0].dailyUsage).toMatchObject({
      stepsUsed: 0,
      stepsLimit: 20,
      tokenCompleteness: "complete",
    });

    const created = await apiA.botSave(makeBotSaveInput({ name: "仅在 A" }));
    expect((await apiA.botList()).some((b) => b.id === created.id)).toBe(true);
    expect((await apiB.botList()).some((b) => b.id === created.id)).toBe(false);
  });

  test("supports create, edit, disable, archive, restore, immutable workspace, and SSH host scoping", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });

    const created = await api.botSave(makeBotSaveInput());
    expect(created.revision).toBe(1);
    expect(created.memoryRevision).toBe(BOT_EMPTY_MEMORY_REVISION);

    // Reject stale expectedRevision on edit.
    await expect(
      api.botSave(
        makeBotSaveInput({
          id: created.id,
          expectedRevision: 99,
          name: "过期版本",
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Reject mutating immutable workspaceId.
    await expect(
      api.botSave(
        makeBotSaveInput({
          id: created.id,
          expectedRevision: 1,
          workspaceId: "ws-erow-api",
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Reject invalid limits (maxParallel > maxWorkers).
    await expect(
      api.botSave(
        makeBotSaveInput({
          id: created.id,
          expectedRevision: 1,
          limits: {
            maxWorkers: 2,
            maxParallel: 3,
            timeoutMinutes: 30,
            dailySteps: 20,
            dailyTokens: null,
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Edit -> disable -> archive -> restore.
    clock += 1_000;
    const disabled = await api.botSave(
      makeBotSaveInput({
        id: created.id,
        expectedRevision: 1,
        enabled: false,
      }),
    );
    expect(disabled.revision).toBe(2);
    expect(disabled.enabled).toBe(false);

    clock += 1_000;
    const archived = await api.botSave(
      makeBotSaveInput({
        id: created.id,
        expectedRevision: 2,
        enabled: false,
        archived: true,
      }),
    );
    expect(archived.archived).toBe(true);
    expect(await api.botList(false)).toHaveLength(0);
    expect(await api.botList(true)).toHaveLength(1);

    clock += 1_000;
    const restored = await api.botSave(
      makeBotSaveInput({
        id: created.id,
        expectedRevision: 3,
        enabled: true,
        archived: false,
      }),
    );
    expect(restored.archived).toBe(false);
    expect(restored.enabled).toBe(true);
    expect(await api.botList(false)).toHaveLength(1);

    // SSH host matching check.
    const host: SshHostConfig = {
      id: "gpu-box",
      name: "GPU Box",
      host: "gpu.internal",
      enabled: true,
      user: null,
      port: null,
      identityFile: null,
      extraSshArgs: [],
      agyCommand: null,
      codexCommand: null,
      defaultRemoteRoot: "/home/dev/work",
    };
    await api.sshHostSave(host);
    const remoteWs = await api.workspaceAddRemote(
      host.id,
      "/home/dev/work/braid",
    );
    await expect(
      api.botSave(
        makeBotSaveInput({
          name: "跨主机错配",
          workspaceId: remoteWs.id,
          coordinator: { key: "coordinator", provider: "agy" },
          workers: [],
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    const remoteBot = await api.botSave(
      makeBotSaveInput({
        name: "远端检查员",
        workspaceId: remoteWs.id,
        coordinator: { key: "coordinator", provider: "ssh:gpu-box:codex" },
        workers: [{ key: "reviewer", provider: "ssh:gpu-box:agy" }],
      }),
    );
    expect(remoteBot.sshHostId).toBe("gpu-box");
  });

  test("handles memory get, save, explicit clear, conflict, UTF-8 16KiB limit, and secret guard", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });
    const bot = await api.botSave(makeBotSaveInput());

    const empty = await api.botMemoryGet(bot.id);
    expect(empty.markdown).toBe("");
    expect(empty.revision).toBe(BOT_EMPTY_MEMORY_REVISION);
    expect(empty.byteLen).toBe(0);

    const content = "交接要逐条列验收证据，保留 STATUS 给合并者。\n";
    clock += 1_000;
    const saved = await api.botMemorySave({
      botId: bot.id,
      markdown: content,
      expectedRevision: empty.revision,
    });
    expect(saved.revision).toBe(sha256Hex(content));
    expect(saved.byteLen).toBe(utf8ByteLength(content));
    expect((await api.botGet(bot.id)).memoryRevision).toBe(saved.revision);

    // Stale expectedRevision rejected without clobbering stored memory.
    await expect(
      api.botMemorySave({
        botId: bot.id,
        markdown: "过期草稿",
        expectedRevision: empty.revision,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await api.botMemoryGet(bot.id)).markdown).toBe(content);

    // Oversize UTF-8 (> 16 KiB) rejected without silent truncation.
    const tooBig = "中".repeat(5462); // 16386 bytes > 16384
    expect(utf8ByteLength(tooBig)).toBeGreaterThan(BOT_LIMITS.maxMemoryBytes);
    await expect(
      api.botMemorySave({
        botId: bot.id,
        markdown: tooBig,
        expectedRevision: saved.revision,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Secret detection rejects without echoing the secret token.
    const fakeSecret = "sk-live-secret-token-1234567890abcdef";
    const secretErr = await api
      .botMemorySave({
        botId: bot.id,
        markdown: `token=${fakeSecret}`,
        expectedRevision: saved.revision,
      })
      .catch((e: { code: string; message: string }) => e);
    expect(secretErr).toMatchObject({ code: "conflict" });
    expect((secretErr as { message: string }).message).not.toContain(
      fakeSecret,
    );

    // Explicit empty string clears memory.
    const cleared = await api.botMemorySave({
      botId: bot.id,
      markdown: "",
      expectedRevision: saved.revision,
    });
    expect(cleared.markdown).toBe("");
    expect(cleared.byteLen).toBe(0);
    expect(cleared.revision).toBe(BOT_EMPTY_MEMORY_REVISION);
  });

  test("covers direct answer, linked taskGet/taskEvents, refusal/maxTokens, requestId idempotency, and explicit acceptance", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });
    const bot = await api.botSave(makeBotSaveInput());

    const startInput = {
      botId: bot.id,
      requestId: "req-answer-1",
      mode: "answer" as const,
      goal: "检查 WP-152 交接证据",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    };

    const run = await api.botRunStart(startInput);
    expect(run.status).toBe("review");
    expect(run.steps).toHaveLength(1);
    expect(run.result?.outcome).toBe("succeeded");
    expect(run.result?.verificationStatus).toBe("unverified");
    expect(run.result?.hasVerificationEvidence).toBe(false);
    expect(run.acceptedAt ?? null).toBeNull();

    // Linked task is queryable via existing taskGet & taskEvents.
    const coordTaskId = run.steps[0].taskId;
    expect(coordTaskId).toBeTruthy();
    const linkedTask = await api.taskGet(coordTaskId as string);
    expect(linkedTask.approvalPolicy).toBe("ask");
    expect(linkedTask.worktree?.baseCommit).toBe(run.baseCommit);
    const events = await api.taskEvents(coordTaskId as string, 0, 50);
    expect(events.some((e) => e.event.type === "turnStarted")).toBe(true);
    expect(events.some((e) => e.event.type === "turnCompleted")).toBe(true);

    // Same requestId + same payload -> idempotent replay returning identical Run (no duplicate task).
    const replay = await api.botRunStart(startInput);
    expect(replay.id).toBe(run.id);
    expect(replay.steps[0].taskId).toBe(coordTaskId);

    // Same requestId + different payload -> conflict!
    await expect(
      api.botRunStart({ ...startInput, goal: "完全不同的目标" }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Stale revision on accept rejected; matching revision records acceptedAt while keeping unverified.
    await expect(
      api.botRunAccept({ runId: run.id, expectedRevision: run.revision - 1 }),
    ).rejects.toMatchObject({ code: "conflict" });

    clock += 5_000;
    const accepted = await api.botRunAccept({
      runId: run.id,
      expectedRevision: run.revision,
    });
    expect(accepted.status).toBe("accepted");
    expect(accepted.acceptedAt).toBe(clock);
    expect(accepted.result?.verificationStatus).toBe("unverified");
    expect(accepted.result?.hasVerificationEvidence).toBe(false);

    // Refusal and MaxTokens are never marked succeeded/review.
    const refused = await api.botRunStart({
      botId: bot.id,
      requestId: "req-refusal",
      mode: "answer",
      goal: "[mock:refusal] 触发拒答",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(refused.status).toBe("failed");
    expect(refused.reasonCode).toBe("turnRefusal");
    expect(refused.steps[0].stopReason).toBe("refusal");
    expect(refused.steps[0].status).toBe("incomplete");
    await expect(
      api.botRunAccept({
        runId: refused.id,
        expectedRevision: refused.revision,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  test("covers two-item plan, zero workers before confirm, editing/deleting items, and duplicate confirm protection", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });
    const bot = await api.botSave(makeBotSaveInput());

    const planned = await api.botRunStart({
      botId: bot.id,
      requestId: "req-plan-1",
      mode: "plan",
      goal: "拆分检查 WP-152 交接",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(planned.status).toBe("awaitingPlan");
    // B2: zero workers before explicit confirmation.
    expect(planned.steps).toHaveLength(1);
    expect(planned.steps[0].kind).toBe("coordinator");
    expect(planned.plan?.items).toHaveLength(2);
    expect(planned.plan?.confirmedAt ?? null).toBeNull();

    const [item1, item2] = planned.plan?.items ?? [];

    // Summary surfaces planConfirm pending action without memory body.
    const [summary] = await api.botList();
    expect(summary.pendingKind).toBe("planConfirm");
    expect(summary.pendingCount).toBe(1);

    // Reject duplicate ID, unknown forged ID, empty items, unauthorized targetKey, and stale revision.
    await expect(
      api.botPlanConfirm({
        runId: planned.id,
        expectedRevision: planned.revision,
        items: [
          { id: item1.id, title: "A", targetKey: "reviewer", prompt: "p1" },
          { id: item1.id, title: "B", targetKey: "tester", prompt: "p2" },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      api.botPlanConfirm({
        runId: planned.id,
        expectedRevision: planned.revision,
        items: [
          { id: "forged-id", title: "X", targetKey: "reviewer", prompt: "p" },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      api.botPlanConfirm({
        runId: planned.id,
        expectedRevision: planned.revision,
        items: [],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      api.botPlanConfirm({
        runId: planned.id,
        expectedRevision: planned.revision,
        items: [
          { id: item1.id, title: "A", targetKey: "coordinator", prompt: "p" },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await expect(
      api.botPlanConfirm({
        runId: planned.id,
        expectedRevision: 999,
        items: [
          { id: item1.id, title: "A", targetKey: "reviewer", prompt: "p" },
        ],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Edit item1 and keep item2, confirm once.
    const confirmItems = [
      {
        id: item1.id,
        title: "核对任务卡（已编辑）",
        targetKey: "reviewer",
        prompt: "逐条检查 WP-152 验收证据。",
      },
      {
        id: item2.id,
        title: item2.title,
        targetKey: "tester",
        prompt: item2.prompt,
      },
    ];
    clock += 2_000;
    const confirmed = await api.botPlanConfirm({
      runId: planned.id,
      expectedRevision: planned.revision,
      items: confirmItems,
    });
    expect(confirmed.status).toBe("review");
    expect(confirmed.steps).toHaveLength(3);
    const workers = confirmed.steps.filter((s) => s.kind === "worker");
    expect(workers).toHaveLength(2);
    expect(workers[0].worktreePath).not.toBe(workers[1].worktreePath);
    expect(workers[0].taskId).not.toBe(workers[1].taskId);

    // Worker 1 diff is accessible through existing diffTask.
    const worker1Diffs = await api.diffTask(workers[0].taskId as string);
    expect(worker1Diffs).toHaveLength(1);

    // Double-click / retry confirm with identical items returns identical Run (no extra workers).
    const replayed = await api.botPlanConfirm({
      runId: planned.id,
      expectedRevision: planned.revision,
      items: confirmItems,
    });
    expect(replayed.steps).toHaveLength(3);
    expect(replayed.steps[1].taskId).toBe(workers[0].taskId);

    // Confirming again with modified items throws conflict.
    await expect(
      api.botPlanConfirm({
        runId: planned.id,
        expectedRevision: planned.revision,
        items: [confirmItems[0]],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  test("handles pending approval and questionnaire scenarios independently via existing approvalRespond/questionRespond", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });
    const bot = await api.botSave(makeBotSaveInput());

    const planned = await api.botRunStart({
      botId: bot.id,
      requestId: "req-wait-both",
      mode: "plan",
      goal: "[mock:approval-and-question] 验证审批和问卷互不阻塞",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    const confirmItems = (planned.plan?.items ?? []).map((item) => ({
      id: item.id,
      title: item.title,
      targetKey: item.targetKey,
      prompt: item.prompt,
    }));

    const executing = await api.botPlanConfirm({
      runId: planned.id,
      expectedRevision: planned.revision,
      items: confirmItems,
    });
    expect(executing.status).toBe("executing");
    const w1 = executing.steps[1];
    const w2 = executing.steps[2];
    expect(w1.status).toBe("waitingApproval");
    expect(w2.status).toBe("waitingQuestion");
    expect(w1.waitingRequestId).toBeTruthy();
    expect(w2.waitingRequestId).toBeTruthy();

    // Pending actions in BotSummary match approvalListPending / questionListPending for dedup.
    const [summary] = await api.botList();
    expect(summary.pendingActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "approval",
          taskId: w1.taskId,
          turnId: w1.turnId,
          requestId: w1.waitingRequestId,
        }),
        expect.objectContaining({
          kind: "question",
          taskId: w2.taskId,
          turnId: w2.turnId,
          requestId: w2.waitingRequestId,
        }),
      ]),
    );
    expect(
      (await api.approvalListPending()).some(
        (a) => a.requestId === w1.waitingRequestId,
      ),
    ).toBe(true);
    expect(
      (await api.questionListPending()).some(
        (q) => q.requestId === w2.waitingRequestId,
      ),
    ).toBe(true);

    // Resolving Worker 1 approval completes Worker 1 while Worker 2 remains waitingQuestion.
    clock += 1_000;
    await api.approvalRespond(
      w1.taskId as string,
      w1.waitingRequestId as string,
      "allow",
    );
    const mid = await api.botRunGet(executing.id);
    expect(mid.status).toBe("executing");
    expect(mid.steps[1].status).toBe("completed");
    expect(mid.steps[2].status).toBe("waitingQuestion");

    // Resolving Worker 2 questionnaire completes the run into review.
    clock += 1_000;
    await api.questionRespond(
      w2.taskId as string,
      w2.waitingRequestId as string,
      [
        {
          questionId: "q1",
          selectedOptionIds: ["current_only"],
          selectedLabels: ["仅检查当前工作包"],
          customText: null,
        },
      ],
      false,
    );
    const done = await api.botRunGet(executing.id);
    expect(done.status).toBe("review");
    expect(done.result?.outcome).toBe("succeeded");
    expect(done.steps[2].status).toBe("completed");
  });

  test("handles partial failure, daily step/token budgets, incomplete token gate, and UTC day rollover", async () => {
    let clock = Date.UTC(2026, 11, 29, 23, 50, 0);
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });

    // Bot with dailySteps = 2 so coordinator (1) + worker1 (2) exhaust budget and worker2 is blocked!
    const bot = await api.botSave(
      makeBotSaveInput({
        limits: {
          maxWorkers: 3,
          maxParallel: 2,
          timeoutMinutes: 30,
          dailySteps: 2,
          dailyTokens: 100_000,
        },
      }),
    );

    const planned = await api.botRunStart({
      botId: bot.id,
      requestId: "req-budget-1",
      mode: "plan",
      goal: "测试每日步数预算拦截",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    const confirmed = await api.botPlanConfirm({
      runId: planned.id,
      expectedRevision: planned.revision,
      items: (planned.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    });
    expect(confirmed.status).toBe("partial");
    expect(confirmed.steps[1].status).toBe("completed");
    expect(confirmed.steps[2].status).toBe("blocked");
    expect(confirmed.steps[2].reasonCode).toBe("dailyStepLimitReached");
    expect(confirmed.result?.outcome).toBe("partial");

    // Next run on same UTC day is blocked by dailySteps.
    await expect(
      api.botRunStart({
        botId: bot.id,
        requestId: "req-budget-2",
        mode: "answer",
        goal: "超出今日配额",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Advance clock past UTC midnight -> quota resets cleanly!
    clock = Date.UTC(2026, 11, 30, 0, 5, 0);
    const updatedBot = await api.botSave(
      makeBotSaveInput({
        id: bot.id,
        expectedRevision: bot.revision,
        limits: {
          maxWorkers: 3,
          maxParallel: 2,
          timeoutMinutes: 30,
          dailySteps: 10,
          dailyTokens: 100_000,
        },
      }),
    );
    const partialPlan = await api.botRunStart({
      botId: updatedBot.id,
      requestId: "req-partial-1",
      mode: "plan",
      goal: "[mock:partial] 第二项截断且用量缺失",
      expectedProfileRevision: updatedBot.revision,
      expectedMemoryRevision: updatedBot.memoryRevision,
    });
    const partialRun = await api.botPlanConfirm({
      runId: partialPlan.id,
      expectedRevision: partialPlan.revision,
      items: (partialPlan.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    });
    expect(partialRun.status).toBe("partial");
    expect(partialRun.steps[2].status).toBe("incomplete");
    expect(partialRun.steps[2].stopReason).toBe("maxTokens");
    expect(partialRun.result?.usage.completeness).toBe("partial");

    // Because dailyTokens is configured and today's usage completeness is partial, new dispatch is blocked!
    await expect(
      api.botRunStart({
        botId: updatedBot.id,
        requestId: "req-after-incomplete-usage",
        mode: "answer",
        goal: "用量不完整时应阻止新派发",
        expectedProfileRevision: updatedBot.revision,
        expectedMemoryRevision: updatedBot.memoryRevision,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  test("handles cancel, botStopAll scoping (never stops ordinary user tasks), unverified stop, active edit guard, and recovery list", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });
    const botA = await api.botSave(makeBotSaveInput({ name: "Bot A" }));
    const botB = await api.botSave(makeBotSaveInput({ name: "Bot B" }));

    // Existing seeded ordinary running task must remain untouched by botStopAll!
    const ordinaryRunningBefore = await api.taskGet("task-running");
    expect(ordinaryRunningBefore.status).toBe("running");

    // Start an active executing run on Bot A and an unverified-stop run on Bot B.
    const planA = await api.botRunStart({
      botId: botA.id,
      requestId: "req-exec-a",
      mode: "plan",
      goal: "[mock:executing] 持续运行中的委托",
      expectedProfileRevision: botA.revision,
      expectedMemoryRevision: botA.memoryRevision,
    });
    const execA = await api.botPlanConfirm({
      runId: planA.id,
      expectedRevision: planA.revision,
      items: (planA.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    });
    expect(execA.status).toBe("executing");

    // While active: cannot modify memory, archive, or edit config, ONLY disable.
    await expect(
      api.botMemorySave({
        botId: botA.id,
        markdown: "活动中禁止修改",
        expectedRevision: botA.memoryRevision,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      api.botSave(
        makeBotSaveInput({
          id: botA.id,
          expectedRevision: botA.revision,
          name: "Bot A Renamed",
          enabled: false,
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Bot B starts an unverified-stop run.
    const runB = await api.botRunStart({
      botId: botB.id,
      requestId: "req-unverified-b",
      mode: "answer",
      goal: "[mock:planning] [mock:unverified-stop] 无法证实停止",
      expectedProfileRevision: botB.revision,
      expectedMemoryRevision: botB.memoryRevision,
    });
    expect(runB.status).toBe("planning");

    // botStopAll targets both active runs and leaves ordinary task-running intact!
    clock += 1_000;
    const report = await api.botStopAll();
    expect(report.items).toHaveLength(2);
    expect(report.requestedCount).toBe(1);
    expect(report.unverifiedCount).toBe(1);
    expect(report.items.find((i) => i.runId === execA.id)?.outcome).toBe(
      "stopped",
    );
    expect(report.items.find((i) => i.runId === runB.id)?.outcome).toBe(
      "unverified",
    );

    // Ordinary task was NOT cancelled by botStopAll!
    expect((await api.taskGet("task-running")).status).toBe("running");

    // Bot A is cancelled and idempotent cancel does not alter it; Bot B is reconciling (occupies slot).
    const afterA = await api.botRunGet(execA.id);
    expect(afterA.status).toBe("cancelled");
    const cancelAgainA = await api.botRunCancel(execA.id);
    expect(cancelAgainA.revision).toBe(afterA.revision);

    const afterB = await api.botRunGet(runB.id);
    expect(afterB.status).toBe("reconciling");
    const listAfter = await api.botList();
    const summaryB = listAfter.find((b) => b.id === botB.id);
    expect(summaryB?.pendingKind).toBe("reconcile");
  });

  test("preserves history on taskDelete / workspaceRemove and paginates runs with same-millisecond cursor", async () => {
    const fixedTs = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => fixedTs, seedDefault: false },
    });
    const bot = await api.botSave(makeBotSaveInput());

    // Create 5 runs at the EXACT same millisecond timestamp to test (createdAt DESC, id DESC) cursor pagination.
    const createdIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await api.botRunStart({
        botId: bot.id,
        requestId: `req-page-${i}`,
        mode: "answer",
        goal: `分页测试 #${i}`,
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      createdIds.push(r.id);
    }

    const page1 = await api.botRunList(bot.id, null, 2);
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toEqual({
      createdAt: fixedTs,
      id: page1.items[1].id,
    });

    const page2 = await api.botRunList(bot.id, page1.nextCursor, 2);
    expect(page2.items).toHaveLength(2);
    expect(page2.hasMore).toBe(true);

    const page3 = await api.botRunList(bot.id, page2.nextCursor, 2);
    expect(page3.items).toHaveLength(1);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor ?? null).toBeNull();

    const combined = [
      ...page1.items.map((r) => r.id),
      ...page2.items.map((r) => r.id),
      ...page3.items.map((r) => r.id),
    ];
    expect(new Set(combined).size).toBe(5);
    expect(combined.sort()).toEqual([...createdIds].sort());

    // Deleting a linked task preserves the BotRun and marks taskMissing = true.
    const firstRun = await api.botRunGet(createdIds[0]);
    const linkedTaskId = firstRun.steps[0].taskId as string;
    await api.taskDelete(linkedTaskId);
    const runAfterTaskDel = await api.botRunGet(createdIds[0]);
    expect(runAfterTaskDel.steps[0].taskMissing).toBe(true);
    expect(runAfterTaskDel.result?.items[0].taskMissing).toBe(true);

    // Removing the workspace preserves Bot history, sets workspaceMissing = true, and only allows archiving.
    await api.workspaceRemove("ws-braid");
    const missingBot = await api.botGet(bot.id);
    expect(missingBot.workspaceMissing).toBe(true);
    expect(missingBot.enabled).toBe(false);
    await expect(
      api.botSave(
        makeBotSaveInput({
          id: bot.id,
          expectedRevision: missingBot.revision,
          enabled: true,
          archived: false,
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    const archivedMissing = await api.botSave(
      makeBotSaveInput({
        id: bot.id,
        expectedRevision: missingBot.revision,
        enabled: false,
        archived: true,
      }),
    );
    expect(archivedMissing.archived).toBe(true);
  });

  test("preserves rawPlanOutput on invalid plan JSON and cancels awaitingPlan when Bot is disabled", async () => {
    const api = createMockApi({ bots: { seedDefault: false } });
    const bot = await api.botSave(makeBotSaveInput());

    // Invalid plan JSON fails cleanly with rawPlanOutput preserved and zero workers.
    const badPlan = await api.botRunStart({
      botId: bot.id,
      requestId: "req-invalid-plan",
      mode: "plan",
      goal: "[mock:invalid-plan] 触发畸形计划 JSON",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(badPlan.status).toBe("failed");
    expect(badPlan.reasonCode).toBe("planParseFailed");
    expect(badPlan.rawPlanOutput).toContain("autoApprove");
    expect(badPlan.steps).toHaveLength(1);

    // Disabling a Bot while awaitingPlan transitions that plan to cancelled (botDisabledCancelled).
    const awaiting = await api.botRunStart({
      botId: bot.id,
      requestId: "req-await-disable",
      mode: "plan",
      goal: "等待确认后停用 Bot",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(awaiting.status).toBe("awaitingPlan");

    const disabled = await api.botSave({
      id: bot.id,
      expectedRevision: bot.revision,
      name: bot.name,
      avatar: bot.avatar,
      purpose: bot.purpose,
      rules: bot.rules,
      workspaceId: bot.workspaceId,
      coordinator: bot.coordinator,
      workers: bot.workers,
      limits: bot.limits,
      enabled: false,
      archived: false,
    });
    expect(disabled.enabled).toBe(false);
    const afterDisable = await api.botRunGet(awaiting.id);
    expect(afterDisable.status).toBe("cancelled");
    expect(afterDisable.reasonCode).toBe("botDisabledCancelled");
  });

  test("createMockBotsModule.reset restores initial in-memory state cleanly", async () => {
    const seed = createSeedState();
    const tasks = new Map(seed.tasks.map((t) => [t.id, structuredClone(t)]));
    const eventsByTask = new Map(Object.entries(seed.eventsByTask));
    const diffsByTask = new Map(Object.entries(seed.diffsByTask));
    const mod = createMockBotsModule({
      workspaces: new Map(seed.workspaces.map((w) => [w.id, w])),
      workspaceBranches: new Map(Object.entries(seed.workspaceBranches)),
      tasks,
      eventsByTask,
      diffsByTask,
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      resolveProvider: () => ({
        exists: true,
        ready: true,
        enabled: true,
        hostId: null,
      }),
      emitTaskEvent: (task, turnId, event) => {
        const seq = task.lastEventSeq + 1;
        task.lastEventSeq = seq;
        const env = { taskId: task.id, seq, ts: Date.now(), turnId, event };
        const list = eventsByTask.get(task.id) ?? [];
        list.push(env);
        eventsByTask.set(task.id, list);
        return env;
      },
      emitTaskUpdated: () => {},
      clearPendingForTask: () => {},
      options: { seedDefault: true },
    });

    const before = await mod.api.botList();
    expect(before).toHaveLength(1);
    const extra = await mod.api.botSave(makeBotSaveInput({ name: "临时 Bot" }));
    expect(await mod.api.botList()).toHaveLength(2);
    expect((await mod.api.botGet(extra.id)).name).toBe("临时 Bot");

    mod.reset();
    expect(await mod.api.botList()).toHaveLength(1);
    await expect(mod.api.botGet(extra.id)).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("WP-162A v1.67 botRunReconcile & realistic async transition mock", () => {
  test("botRunReconcile validates not_found, non-reconciling state, stale revision, reprobe hold, confirmStopped settlement, and slot release", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });
    const bot = await api.botSave(makeBotSaveInput());

    // Unknown runId -> not_found
    await expect(
      api.botRunReconcile({
        runId: "run-does-not-exist",
        expectedRevision: 1,
        action: "reprobe",
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Non-reconciling run -> conflict + [invalidStateTransition]
    const answerRun = await api.botRunStart({
      botId: bot.id,
      requestId: "req-reconcile-non-reconciling",
      mode: "answer",
      goal: "普通直接答复",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(answerRun.status).toBe("review");
    await expect(
      api.botRunReconcile({
        runId: answerRun.id,
        expectedRevision: answerRun.revision,
        action: "confirmStopped",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("[invalidStateTransition]"),
    });

    // Enter reconciling via [mock:unverified-stop]
    clock += 1_000;
    const started = await api.botRunStart({
      botId: bot.id,
      requestId: "req-reconcile-stuck",
      mode: "answer",
      goal: "[mock:planning] [mock:unverified-stop] 无法证实远端停止",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(started.status).toBe("planning");

    clock += 1_000;
    const reconciling = await api.botRunCancel(started.id);
    expect(reconciling.status).toBe("reconciling");
    expect(reconciling.reasonCode).toBe("stopUnverified");

    // Repeated cancel & botStopAll cannot escape reconciling (BUG-04 invariant)
    const cancelAgain = await api.botRunCancel(started.id);
    expect(cancelAgain.status).toBe("reconciling");
    const stopAllAgain = await api.botStopAll();
    expect(stopAllAgain.unverifiedCount).toBe(1);
    expect((await api.botRunGet(started.id)).status).toBe("reconciling");

    // Execution slot remains occupied while reconciling
    await expect(
      api.botRunStart({
        botId: bot.id,
        requestId: "req-blocked-by-reconciling",
        mode: "answer",
        goal: "尝试在占槽时启动",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("[activeRunExists]"),
    });

    // Stale expectedRevision -> conflict + [revisionMismatch]
    await expect(
      api.botRunReconcile({
        runId: started.id,
        expectedRevision: reconciling.revision - 1,
        action: "confirmStopped",
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("[revisionMismatch]"),
    });

    // reprobe without recovery signal keeps reconciling, clarifies still pending, keeps slot occupied
    clock += 1_000;
    const reprobed = await api.botRunReconcile({
      runId: started.id,
      expectedRevision: reconciling.revision,
      action: "reprobe",
    });
    expect(reprobed.status).toBe("reconciling");
    expect(reprobed.revision).toBe(reconciling.revision + 1);
    expect(reprobed.error).toContain("仍无法证实");

    // confirmStopped settles reconciling steps to interrupted, synthesizes unverified BotResult, and releases slot
    clock += 1_000;
    const settled = await api.botRunReconcile({
      runId: started.id,
      expectedRevision: reprobed.revision,
      action: "confirmStopped",
    });
    expect(settled.status).toBe("interrupted");
    expect(settled.revision).toBe(reprobed.revision + 1);
    expect(settled.steps[0].status).toBe("interrupted");
    expect(settled.result?.outcome).toBe("interrupted");
    expect(settled.result?.verificationStatus).toBe("unverified");
    expect(settled.result?.hasVerificationEvidence).toBe(false);

    // Linked task is no longer running and summary no longer surfaces reconcile pending
    const linkedTask = await api.taskGet(settled.steps[0].taskId as string);
    expect(linkedTask.status).toBe("cancelled");
    const [summaryAfter] = await api.botList();
    expect(
      summaryAfter.pendingActions.some((a) => a.kind === "reconcile"),
    ).toBe(false);
    expect(summaryAfter.currentRun?.id).toBe(started.id);
    expect(summaryAfter.currentRun?.status).toBe("interrupted");
    expect(summaryAfter.currentRun?.pendingKind).toBeUndefined();
    expect(summaryAfter.activeTaskIds).toHaveLength(0);

    // Execution slot is released: Bot can immediately start a new delegation Run
    clock += 1_000;
    const nextRun = await api.botRunStart({
      botId: bot.id,
      requestId: "req-after-reconcile-release",
      mode: "answer",
      goal: "解除占槽后的新委托",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(nextRun.status).toBe("review");
  });

  test("botRunReconcile preserves completed worker evidence as partial on confirmStopped and auto-settles [mock:reprobe-settled]", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: { now: () => clock, seedDefault: false },
    });
    const bot = await api.botSave(makeBotSaveInput());

    // Part A: mixed completed worker + reconciling worker -> confirmStopped yields partial with preserved evidence
    const planA = await api.botRunStart({
      botId: bot.id,
      requestId: "req-mixed-confirm",
      mode: "plan",
      goal: "[mock:approval] [mock:unverified-stop] 混合已完成与待核实步骤",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    const execA = await api.botPlanConfirm({
      runId: planA.id,
      expectedRevision: planA.revision,
      items: (planA.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    });
    expect(execA.status).toBe("executing");
    expect(execA.steps[1].status).toBe("waitingApproval");
    expect(execA.steps[2].status).toBe("running");

    // Approve worker 1 -> completed with summary & usage while worker 2 stays running
    clock += 1_000;
    await api.approvalRespond(
      execA.steps[1].taskId as string,
      execA.steps[1].waitingRequestId as string,
      "allow",
    );
    const midA = await api.botRunGet(execA.id);
    expect(midA.steps[1].status).toBe("completed");
    const w1Summary = midA.steps[1].summary;
    const w1Usage = midA.steps[1].usage;
    expect(w1Summary).toBeTruthy();

    // Cancel -> worker 1 stays completed, worker 2 enters reconciling
    clock += 1_000;
    const reconcilingA = await api.botRunCancel(execA.id);
    expect(reconcilingA.status).toBe("reconciling");
    expect(reconcilingA.steps[1].status).toBe("completed");
    expect(reconcilingA.steps[2].status).toBe("reconciling");

    // confirmStopped -> partial, worker 1 evidence intact, worker 2 interrupted, slot released
    clock += 1_000;
    const partialA = await api.botRunReconcile({
      runId: execA.id,
      expectedRevision: reconcilingA.revision,
      action: "confirmStopped",
    });
    expect(partialA.status).toBe("partial");
    expect(partialA.steps[1].status).toBe("completed");
    expect(partialA.steps[1].summary).toBe(w1Summary);
    expect(partialA.steps[1].usage).toEqual(w1Usage);
    expect(partialA.steps[2].status).toBe("interrupted");
    expect(partialA.result?.outcome).toBe("partial");
    expect(partialA.result?.verificationStatus).toBe("unverified");

    // Part B: [mock:reprobe-settled] auto-settles via reprobe (interrupted when 0 workers completed)
    clock += 1_000;
    const planB = await api.botRunStart({
      botId: bot.id,
      requestId: "req-reprobe-settled-interrupted",
      mode: "plan",
      goal: "[mock:unverified-stop] [mock:reprobe-settled] 探测确认已停",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    const execB = await api.botPlanConfirm({
      runId: planB.id,
      expectedRevision: planB.revision,
      items: (planB.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    });
    const reconcilingB = await api.botRunCancel(execB.id);
    expect(reconcilingB.status).toBe("reconciling");

    clock += 1_000;
    const settledB = await api.botRunReconcile({
      runId: execB.id,
      expectedRevision: reconcilingB.revision,
      action: "reprobe",
    });
    expect(settledB.status).toBe("interrupted");
    expect(settledB.steps[1].status).toBe("interrupted");
    expect(settledB.steps[2].status).toBe("interrupted");
    expect(settledB.result?.outcome).toBe("interrupted");
    expect(settledB.result?.verificationStatus).toBe("unverified");

    // Part C: [mock:approval] [mock:unverified-stop] [mock:reprobe-settled] -> reprobe yields partial
    clock += 1_000;
    const planC = await api.botRunStart({
      botId: bot.id,
      requestId: "req-reprobe-settled-partial",
      mode: "plan",
      goal: "[mock:approval] [mock:unverified-stop] [mock:reprobe-settled] 部分完成自动探测结算",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    const execC = await api.botPlanConfirm({
      runId: planC.id,
      expectedRevision: planC.revision,
      items: (planC.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      })),
    });
    await api.approvalRespond(
      execC.steps[1].taskId as string,
      execC.steps[1].waitingRequestId as string,
      "allow",
    );
    const reconcilingC = await api.botRunCancel(execC.id);
    const settledC = await api.botRunReconcile({
      runId: execC.id,
      expectedRevision: reconcilingC.revision,
      action: "reprobe",
    });
    expect(settledC.status).toBe("partial");
    expect(settledC.steps[1].status).toBe("completed");
    expect(settledC.steps[2].status).toBe("interrupted");
    expect(settledC.result?.outcome).toBe("partial");

    // Slot is released after reprobe settlement
    const followup = await api.botRunStart({
      botId: bot.id,
      requestId: "req-after-reprobe-settled",
      mode: "answer",
      goal: "探测释放后的新委托",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    expect(followup.status).toBe("review");
  });

  test("supports deterministic zero-timer async state transitions ([mock:async-plan], [mock:async-answer], [mock:async-exec]) with event and silent-polling modes", async () => {
    let clock = 1_800_000_000_000;
    const api = createMockApi({
      bots: {
        now: () => clock,
        seedDefault: false,
        asyncTransitionDelayMs: null,
      },
    });
    const bot = await api.botSave(makeBotSaveInput());

    const taskEvents: string[] = [];
    const taskUpdates: string[] = [];
    const unsubEvent = api.onTaskEvent((env) =>
      taskEvents.push(`${env.taskId}:${env.event.type}`),
    );
    const unsubUpdate = api.onTaskUpdated((task) =>
      taskUpdates.push(`${task.id}:${task.status}`),
    );

    try {
      // 1. [mock:async-plan] + [mock:async-exec] full real-backend-like lifecycle
      const startedPlan = await api.botRunStart({
        botId: bot.id,
        requestId: "req-async-plan-exec",
        mode: "plan",
        goal: "[mock:async-plan] [mock:async-exec] 模拟真实异步规划与执行",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      expect(startedPlan.status).toBe("planning");
      expect(startedPlan.revision).toBe(1);
      expect(startedPlan.plan ?? null).toBeNull();
      expect(startedPlan.steps).toHaveLength(1);
      expect(startedPlan.steps[0].status).toBe("running");
      expect(api.pendingAsyncTransitionCount()).toBe(1);

      // Idempotent replay while still planning does not double-queue
      const replayPlanning = await api.botRunStart({
        botId: bot.id,
        requestId: "req-async-plan-exec",
        mode: "plan",
        goal: "[mock:async-plan] [mock:async-exec] 模拟真实异步规划与执行",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      expect(replayPlanning.id).toBe(startedPlan.id);
      expect(api.pendingAsyncTransitionCount()).toBe(1);

      taskEvents.length = 0;
      taskUpdates.length = 0;
      clock += 1_000;
      expect(api.advanceAsyncTransitions()).toBe(1);
      expect(api.pendingAsyncTransitionCount()).toBe(0);

      const awaitingPlan = await api.botRunGet(startedPlan.id);
      expect(awaitingPlan.status).toBe("awaitingPlan");
      expect(awaitingPlan.revision).toBe(2);
      expect(awaitingPlan.plan?.items).toHaveLength(2);
      expect(awaitingPlan.steps).toHaveLength(1);
      expect(awaitingPlan.steps[0].status).toBe("completed");
      expect(taskEvents.some((e) => e.endsWith(":turnCompleted"))).toBe(true);
      expect(taskUpdates.some((u) => u.endsWith(":idle"))).toBe(true);

      // Confirm plan -> immediately returns executing with running workers
      clock += 1_000;
      const executing = await api.botPlanConfirm({
        runId: awaitingPlan.id,
        expectedRevision: awaitingPlan.revision,
        items: (awaitingPlan.plan?.items ?? []).map((item) => ({
          id: item.id,
          title: item.title,
          targetKey: item.targetKey,
          prompt: item.prompt,
        })),
      });
      expect(executing.status).toBe("executing");
      expect(executing.revision).toBe(3);
      expect(executing.steps).toHaveLength(3);
      expect(executing.steps[1].status).toBe("running");
      expect(executing.steps[2].status).toBe("running");
      expect(api.pendingAsyncTransitionCount()).toBe(1);

      taskEvents.length = 0;
      taskUpdates.length = 0;
      clock += 1_000;
      expect(api.advanceAsyncTransitions(executing.id)).toBe(1);
      expect(api.pendingAsyncTransitionCount()).toBe(0);

      const reviewRun = await api.botRunGet(executing.id);
      expect(reviewRun.status).toBe("review");
      expect(reviewRun.revision).toBe(4);
      expect(reviewRun.steps[1].status).toBe("completed");
      expect(reviewRun.steps[2].status).toBe("completed");
      expect(reviewRun.result?.outcome).toBe("succeeded");
      expect(reviewRun.result?.verificationStatus).toBe("unverified");
      expect(taskEvents.some((e) => e.endsWith(":turnCompleted"))).toBe(true);
      expect(taskUpdates.some((u) => u.endsWith(":idle"))).toBe(true);

      // 2. [mock:async-answer]: planning -> review
      clock += 1_000;
      const asyncAnswer = await api.botRunStart({
        botId: bot.id,
        requestId: "req-async-answer",
        mode: "answer",
        goal: "[mock:async-answer] 异步直接答复",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      expect(asyncAnswer.status).toBe("planning");
      expect(asyncAnswer.steps[0].status).toBe("running");
      expect(api.pendingAsyncTransitionCount()).toBe(1);

      clock += 1_000;
      expect(api.advanceAsyncTransitions()).toBe(1);
      const answered = await api.botRunGet(asyncAnswer.id);
      expect(answered.status).toBe("review");
      expect(answered.revision).toBe(2);
      expect(answered.steps[0].status).toBe("completed");
      expect(answered.result?.outcome).toBe("succeeded");
      expect(answered.result?.items[0].summary).toContain("异步直接答复");

      // 3. [mock:silent-async] suppresses push notifications so polling-only sync can be tested (BUG-01)
      clock += 1_000;
      const silentPlan = await api.botRunStart({
        botId: bot.id,
        requestId: "req-async-silent",
        mode: "plan",
        goal: "[mock:async-plan] [mock:async-exec] [mock:silent-async] 纯轮询同步测试",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      expect(silentPlan.status).toBe("planning");

      taskEvents.length = 0;
      taskUpdates.length = 0;
      expect(api.advanceAsyncTransitions(silentPlan.id)).toBe(1);
      expect(taskEvents).toHaveLength(0);
      expect(taskUpdates).toHaveLength(0);
      const silentAwaiting = await api.botRunGet(silentPlan.id);
      expect(silentAwaiting.status).toBe("awaitingPlan");

      const silentExec = await api.botPlanConfirm({
        runId: silentAwaiting.id,
        expectedRevision: silentAwaiting.revision,
        items: (silentAwaiting.plan?.items ?? []).map((item) => ({
          id: item.id,
          title: item.title,
          targetKey: item.targetKey,
          prompt: item.prompt,
        })),
      });
      expect(silentExec.status).toBe("executing");

      taskEvents.length = 0;
      taskUpdates.length = 0;
      expect(api.advanceAsyncTransitions(silentExec.id)).toBe(1);
      expect(taskEvents).toHaveLength(0);
      expect(taskUpdates).toHaveLength(0);
      expect((await api.botRunGet(silentExec.id)).status).toBe("review");

      // 4. Cancelling while an async transition is queued clears it cleanly and never overwrites cancelled
      clock += 1_000;
      const toCancel = await api.botRunStart({
        botId: bot.id,
        requestId: "req-async-cancel",
        mode: "plan",
        goal: "[mock:async-plan] 规划中途取消",
        expectedProfileRevision: bot.revision,
        expectedMemoryRevision: bot.memoryRevision,
      });
      expect(toCancel.status).toBe("planning");
      expect(api.pendingAsyncTransitionCount()).toBe(1);

      const cancelled = await api.botRunCancel(toCancel.id);
      expect(cancelled.status).toBe("cancelled");
      expect(api.pendingAsyncTransitionCount()).toBe(0);
      expect(api.advanceAsyncTransitions()).toBe(0);
      expect((await api.botRunGet(toCancel.id)).status).toBe("cancelled");
    } finally {
      unsubEvent();
      unsubUpdate();
    }
  });

  test("auto-fires async transitions on configured asyncTransitionDelayMs timer and cancels timers on resetBots", async () => {
    vi.useFakeTimers();
    try {
      expect(DEFAULT_BOT_ASYNC_TRANSITION_DELAY_MS).toBe(300);

      // Default 300ms delay + emitAsyncTaskEvents: false
      const api = createMockApi({
        bots: { seedDefault: false, emitAsyncTaskEvents: false },
      });
      const bot = await api.botSave(makeBotSaveInput());

      const pushedEvents: string[] = [];
      const unsub = api.onTaskEvent((env) => pushedEvents.push(env.event.type));
      try {
        const started = await api.botRunStart({
          botId: bot.id,
          requestId: "req-timer-default",
          mode: "plan",
          goal: "[mock:async-plan] 默认 300ms 自动流转",
          expectedProfileRevision: bot.revision,
          expectedMemoryRevision: bot.memoryRevision,
        });
        expect(started.status).toBe("planning");
        pushedEvents.length = 0;

        vi.advanceTimersByTime(299);
        expect((await api.botRunGet(started.id)).status).toBe("planning");

        vi.advanceTimersByTime(1);
        const afterTimer = await api.botRunGet(started.id);
        expect(afterTimer.status).toBe("awaitingPlan");
        expect(afterTimer.plan?.items).toHaveLength(2);
        // emitAsyncTaskEvents: false suppressed push notifications
        expect(pushedEvents).toHaveLength(0);
      } finally {
        unsub();
      }

      // Custom 50ms delay + resetBots cancels pending timer cleanly
      const fastApi = createMockApi({
        bots: { seedDefault: false, asyncTransitionDelayMs: 50 },
      });
      const fastBot = await fastApi.botSave(makeBotSaveInput());
      const pendingRun = await fastApi.botRunStart({
        botId: fastBot.id,
        requestId: "req-timer-reset",
        mode: "answer",
        goal: "[mock:async-answer] 重置前待触发",
        expectedProfileRevision: fastBot.revision,
        expectedMemoryRevision: fastBot.memoryRevision,
      });
      expect(pendingRun.status).toBe("planning");
      expect(fastApi.pendingAsyncTransitionCount()).toBe(1);

      fastApi.resetBots();
      expect(fastApi.pendingAsyncTransitionCount()).toBe(0);
      vi.advanceTimersByTime(100);
      await expect(fastApi.botRunGet(pendingRun.id)).rejects.toMatchObject({
        code: "not_found",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
