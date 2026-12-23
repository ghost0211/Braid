import type {
  SshHostConfig,
  Task,
  TaskEvent,
  TaskEventEnvelope,
  TaskStatus,
} from "@braid/protocol-ts";
import { describe, expect, test } from "vitest";
import { createMockApi } from "../mock";
import {
  getDiffFixture,
  listAvailableScenarios,
  loadScenarioSteps,
} from "./fixtures";

test("mock CLI update emits and preserves the detected version", async () => {
  const api = createMockApi();
  const before = await api.providerCheckUpdate("codex");
  expect(before).toMatchObject({
    status: "updateAvailable",
    currentVersion: "0.174.0",
    latestVersion: "0.175.0",
  });
  expect((await api.providerCheckUpdate("agy")).status).toBe("upToDate");
  const published: Array<string | null> = [];
  const unsubscribe = api.onProviderUpdated((provider) => {
    if (provider.id === "codex") published.push(provider.version);
  });
  try {
    const updating = api.providerUpdate("codex");
    await expect(api.providerUpdate("codex")).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(updating).resolves.toMatchObject({
      newVersion: "0.175.0",
      updated: true,
    });
    expect(published).toEqual(["0.175.0"]);
    expect((await api.providerProbe("codex")).version).toBe("0.175.0");
    expect((await api.providerCheckUpdate("codex")).status).toBe("upToDate");
  } finally {
    unsubscribe();
  }
});

function waitForEvent(
  api: ReturnType<typeof createMockApi>,
  taskId: string,
  predicate: (env: TaskEventEnvelope) => boolean,
  timeoutMs = 3000,
): Promise<TaskEventEnvelope[]> {
  return new Promise((resolve, reject) => {
    const collected: TaskEventEnvelope[] = [];
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out waiting for event on task ${taskId}`));
    }, timeoutMs);
    const unsub = api.onTaskEvent((env) => {
      if (env.taskId !== taskId) {
        return;
      }
      collected.push(env);
      if (predicate(env)) {
        clearTimeout(timer);
        unsub();
        resolve(collected);
      }
    });
  });
}

describe("createMockApi", () => {
  test("keeps local and SSH providers scoped to the right project", async () => {
    const api = createMockApi();
    const host: SshHostConfig = {
      id: "dev",
      name: "Dev",
      host: "dev-gpu",
      enabled: true,
      user: null,
      port: null,
      identityFile: null,
      extraSshArgs: [],
      agyCommand: null,
      codexCommand: null,
      defaultRemoteRoot: "/home/dev/projects",
    };
    await api.sshHostSave(host);
    const repo = await api.workspaceAddRemote(
      host.id,
      "/home/dev/projects/braid-demo",
    );
    expect(repo.sshHostId).toBe("dev");
    const [local] = await api.workspaceList();
    const input = {
      workspaceId: repo.id,
      initialPrompt: [],
      useWorktree: true,
      approvalPolicy: "ask" as const,
    };
    const task = await api.taskCreate({ ...input, provider: "ssh:dev:codex" });
    expect(task.worktree?.path).toMatch(
      /^\/home\/dev\/\.local\/share\/braid\/worktrees\//,
    );
    await expect(
      api.taskCreate({ ...input, provider: "codex" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      api.taskCreate({
        ...input,
        workspaceId: local.id,
        provider: "ssh:dev:codex",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await api.sshHostSave({ ...host, enabled: false });
    await expect(
      api.taskCreate({ ...input, provider: "ssh:dev:codex" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  test("pre-seeds 2 workspaces and tasks covering all TaskStatus values and unread", async () => {
    const api = createMockApi({ speed: 1000 });

    const workspaces = await api.workspaceList();
    expect(workspaces).toHaveLength(2);
    expect(workspaces.some((ws) => ws.path.includes("工作空间"))).toBe(true);

    const allTasks = await api.taskList();
    const statuses = new Set<TaskStatus>(allTasks.map((task) => task.status));
    const expectedStatuses: TaskStatus[] = [
      "idle",
      "starting",
      "running",
      "awaitingApproval",
      "failed",
      "cancelled",
      "disconnected",
    ];
    for (const status of expectedStatuses) {
      expect(statuses.has(status)).toBe(true);
    }
    expect(allTasks.some((task) => task.unread)).toBe(true);
    expect(allTasks.some((task) => task.pinned)).toBe(true);
    expect(allTasks.some((task) => task.archived)).toBe(true);

    const activeTasks = await api.taskList({ archived: false });
    expect(activeTasks.every((task) => !task.archived)).toBe(true);

    const providers = await api.providerList();
    expect(providers.map((p) => p.id)).toEqual([
      "agy",
      "codex",
      "claude",
      "kimi",
      "minimax",
      "mock",
    ]);
    // Uninstalled built-in presets default to disabled until enabled explicitly.
    expect((await api.providerConfigGet("kimi")).enabled).toBe(false);
    expect((await api.providerConfigGet("minimax")).enabled).toBe(false);
    expect(await api.providerModels("kimi")).toEqual([]);
    expect(await api.providerModels("minimax")).toEqual([]);
    await api.providerConfigSet("kimi", {
      ...(await api.providerConfigGet("kimi")),
      enabled: true,
    });
    await api.providerConfigSet("minimax", {
      ...(await api.providerConfigGet("minimax")),
      enabled: true,
    });
    expect((await api.providerModels("kimi")).length).toBeGreaterThan(0);
    expect((await api.providerModels("minimax")).length).toBeGreaterThan(0);
    const agyModels = await api.providerModels("agy");
    expect(agyModels.some((m) => m.efforts.length === 0)).toBe(true);
    expect(await api.providerUsage("agy")).not.toBeNull();
    expect(await api.providerUsage("claude")).toBeNull();
  });

  test("replays tool-heavy fixture with exact event sequence, contiguous seq, and matching diffs", async () => {
    const api = createMockApi({ speed: 1000 });
    const workspaces = await api.workspaceList();
    const task = await api.taskCreate({
      workspaceId: workspaces[0].id,
      provider: "mock",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });

    const updatedStatuses: TaskStatus[] = [];
    const unsubUpdate = api.onTaskUpdated((updated: Task) => {
      if (updated.id === task.id) {
        updatedStatuses.push(updated.status);
      }
    });

    const promptContent = [{ text: { text: "/mock tool-heavy" } }];
    const donePromise = waitForEvent(
      api,
      task.id,
      (env) => env.event.type === "turnCompleted",
    );
    const turnId = await api.taskPrompt(task.id, promptContent);
    await donePromise;
    unsubUpdate();

    const allEvents = await api.taskEvents(task.id, 0, 1000);
    expect(allEvents.length).toBeGreaterThan(0);

    // Verify strictly contiguous seq starting at 1.
    allEvents.forEach((env, index) => {
      expect(env.seq).toBe(index + 1);
      expect(env.taskId).toBe(task.id);
    });

    // Verify pagination with afterSeq + limit.
    const page = await api.taskEvents(task.id, 3, 5);
    expect(page.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);

    // Compare replayed turn events 1-to-1 with fixtures/sessions/tool-heavy.jsonl.
    const fixtureSteps = await loadScenarioSteps("tool-heavy");
    const expectedFixtureEvents: TaskEvent[] = fixtureSteps
      .filter((step) => step.kind === "event")
      .map((step) => {
        if (step.event.type === "turnStarted") {
          return { ...step.event, turnId, content: promptContent };
        }
        if (step.event.type === "turnCompleted") {
          return { ...step.event, turnId };
        }
        return step.event;
      });

    const replayedTurnEvents = allEvents
      .filter((env) => env.turnId === turnId)
      .map((env) => env.event);
    expect(replayedTurnEvents).toEqual(expectedFixtureEvents);

    // Verify status transitions and unread flag.
    expect(updatedStatuses).toContain("running");
    expect(updatedStatuses[updatedStatuses.length - 1]).toBe("idle");
    const finalTask = await api.taskGet(task.id);
    expect(finalTask.status).toBe("idle");
    expect(finalTask.unread).toBe(true);
    expect(finalTask.diffStats).toEqual({
      files: 3,
      additions: 42,
      deletions: 1,
    });

    // Verify diff API matches fixtures/diffs/tool-heavy.json.
    const diffFixture = getDiffFixture("tool-heavy");
    expect(diffFixture).not.toBeNull();
    const taskDiffs = await api.diffTask(task.id);
    const turnDiffs = await api.diffTurn(task.id, turnId);
    expect(taskDiffs).toEqual(diffFixture?.summaries);
    expect(turnDiffs).toEqual(diffFixture?.summaries);

    const loginDiff = await api.diffFile(task.id, "src/auth/login.ts", "task");
    expect(loginDiff).toEqual(diffFixture?.files["src/auth/login.ts"]);

    const otpFile = await api.fileRead(task.id, "src/auth/otp.ts");
    expect(otpFile.binary).toBe(false);
    expect(otpFile.text).toBe(diffFixture?.files["src/auth/otp.ts"].newText);
  });

  test("handles permission pause, allow/deny branches, and fullAuto policy", async () => {
    const api = createMockApi({ speed: 1000 });

    // 1. Seeded awaitingApproval task responds cleanly.
    const initialPending = await api.approvalListPending();
    expect(initialPending).toHaveLength(1);
    expect(initialPending[0].requestId).toBe("r-seed-1");
    await api.approvalRespond("task-awaiting", "r-seed-1", "allow");
    expect(await api.approvalListPending()).toHaveLength(0);
    expect((await api.taskGet("task-awaiting")).status).toBe("idle");

    // 2. Allow branch on /mock permission.
    const allowTask = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    const permRequested = waitForEvent(
      api,
      allowTask.id,
      (env) => env.event.type === "permissionRequested",
    );
    await api.taskPrompt(allowTask.id, [
      { text: { text: "/mock permission" } },
    ]);
    const beforeAllow = await permRequested;
    const permEvent = beforeAllow[beforeAllow.length - 1].event;
    expect(permEvent.type).toBe("permissionRequested");
    if (permEvent.type === "permissionRequested") {
      expect(permEvent.options).toHaveLength(2);
      expect(permEvent.options.map((o) => o.kind)).toEqual([
        "allowOnce",
        "rejectOnce",
      ]);
    }
    expect((await api.taskGet(allowTask.id)).status).toBe("awaitingApproval");
    expect(await api.approvalListPending()).toHaveLength(1);

    const allowDone = waitForEvent(
      api,
      allowTask.id,
      (env) => env.event.type === "turnCompleted",
    );
    await api.approvalRespond(allowTask.id, "r1", "allow");
    const allowEvents = await allowDone;
    expect(
      allowEvents.some(
        (env) => env.event.type === "permissionResolved" && !env.event.byPolicy,
      ),
    ).toBe(true);
    expect(
      allowEvents.some(
        (env) =>
          env.event.type === "toolCallUpdated" &&
          env.event.status === "completed",
      ),
    ).toBe(true);
    expect((await api.taskGet(allowTask.id)).status).toBe("idle");

    // 3. Deny branch on /mock permission.
    const denyDone = waitForEvent(
      api,
      allowTask.id,
      (env) => env.event.type === "permissionRequested",
    );
    await api.taskPrompt(allowTask.id, [
      { text: { text: "/mock permission" } },
    ]);
    await denyDone;
    const afterDenyPromise = waitForEvent(
      api,
      allowTask.id,
      (env) => env.event.type === "turnCompleted",
    );
    await api.approvalRespond(allowTask.id, "r1", "deny");
    const afterDeny = await afterDenyPromise;
    expect(
      afterDeny.some(
        (env) =>
          env.event.type === "toolCallUpdated" && env.event.status === "failed",
      ),
    ).toBe(true);

    // 4. FullAuto policy auto-resolves with byPolicy: true.
    const autoTask = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      approvalPolicy: "fullAuto",
      useWorktree: false,
      initialPrompt: [],
    });
    const autoDone = waitForEvent(
      api,
      autoTask.id,
      (env) => env.event.type === "turnCompleted",
    );
    await api.taskPrompt(autoTask.id, [{ text: { text: "/mock permission" } }]);
    const autoEvents = await autoDone;
    expect(
      autoEvents.some(
        (env) => env.event.type === "permissionResolved" && env.event.byPolicy,
      ),
    ).toBe(true);
  });

  test("handles cancel, crash, retry, disconnected auto-reconnect, and long scenario", async () => {
    // 1. Cancel mid-stream at normal speed.
    const slowApi = createMockApi({ speed: 1 });
    const cancelTask = await slowApi.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    const firstDelta = waitForEvent(
      slowApi,
      cancelTask.id,
      (env) => env.event.type === "messageDelta",
    );
    await slowApi.taskPrompt(cancelTask.id, [
      { text: { text: "/mock basic-chat" } },
    ]);
    await firstDelta;

    const cancelledDone = waitForEvent(
      slowApi,
      cancelTask.id,
      (env) => env.event.type === "turnCompleted",
    );
    await slowApi.taskCancel(cancelTask.id);
    const cancelledEvents = await cancelledDone;
    const lastCancelEvent = cancelledEvents[cancelledEvents.length - 1].event;
    expect(lastCancelEvent.type).toBe("turnCompleted");
    if (lastCancelEvent.type === "turnCompleted") {
      expect(lastCancelEvent.stopReason).toBe("cancelled");
    }
    expect((await slowApi.taskGet(cancelTask.id)).status).toBe("cancelled");

    // 2. A new prompt reconnects directly after a crash.
    const fastApi = createMockApi({ speed: 1000 });
    const crashTask = await fastApi.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    const crashDone = waitForEvent(
      fastApi,
      crashTask.id,
      (env) => env.event.type === "error",
    );
    await fastApi.taskPrompt(crashTask.id, [{ text: { text: "/mock crash" } }]);
    await crashDone;
    expect((await fastApi.taskGet(crashTask.id)).status).toBe("failed");
    const recovered = waitForEvent(
      fastApi,
      crashTask.id,
      (env) => env.event.type === "turnCompleted",
    );
    await fastApi.taskPrompt(crashTask.id, [
      { text: { text: "/mock basic-chat" } },
    ]);
    expect(
      (await recovered).some(({ event }) => event.type === "sessionStarted"),
    ).toBe(true);
    expect((await fastApi.taskGet(crashTask.id)).status).toBe("idle");

    // 3. Disconnected task auto-reconnects on prompt.
    const reconnectDone = waitForEvent(
      fastApi,
      "task-disconnected",
      (env) => env.event.type === "turnCompleted",
    );
    await fastApi.taskPrompt("task-disconnected", [
      { text: { text: "/mock cjk-paths" } },
    ]);
    const reconnectEvents = await reconnectDone;
    expect(
      reconnectEvents.some((env) => env.event.type === "sessionStarted"),
    ).toBe(true);
    expect((await fastApi.taskGet("task-disconnected")).status).toBe("idle");

    // 4. All 7 scenarios exist and long.jsonl replays with contiguous seq.
    expect(listAvailableScenarios()).toEqual(
      expect.arrayContaining([
        "basic-chat",
        "cjk-paths",
        "crash",
        "long",
        "markdown-showcase",
        "permission",
        "tool-heavy",
      ]),
    );
    const longTask = await fastApi.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    const longDone = waitForEvent(
      fastApi,
      longTask.id,
      (env) => env.event.type === "turnCompleted",
      5000,
    );
    await fastApi.taskPrompt(longTask.id, [{ text: { text: "/mock long" } }]);
    await longDone;
    const longEvents = await fastApi.taskEvents(longTask.id, 0, 20000);
    expect(longEvents.length).toBeGreaterThan(8000);
    expect(longEvents[longEvents.length - 1].seq).toBe(longEvents.length);
  });

  test("supports file, git, workspace, settings, and terminal operations", async () => {
    const api = createMockApi({ speed: 1000 });

    // Workspace search and add
    const matches = await api.workspaceSearchFiles("ws-braid", "auth", 10);
    expect(matches).toContain("src/auth/login.ts");
    const addedWs = await api.workspaceAdd("D:\\proj\\新 项目\\");
    expect(addedWs.name).toBe("新 项目");

    // File read: text, binary, and path traversal guard
    const binaryFile = await api.fileRead(
      "task-idle-unread",
      "assets/logo.png",
    );
    expect(binaryFile).toEqual({
      binary: true,
      size: 2048,
      scope: "workspace",
    });
    await expect(
      api.fileRead("task-idle-unread", "../secret.txt"),
    ).rejects.toMatchObject({ code: "invalid_path" });
    await expect(
      api.fileReadExternal("task-idle-unread", "C:/Users/alice/.ssh/id_rsa"),
    ).rejects.toMatchObject({ code: "invalid_path" });

    // Git status & file revert
    const git = await api.gitStatus("task-idle-unread");
    expect(git.isWorktree).toBe(true);
    expect(git.branch).toBe("braid/otp-login");
    await api.fileRevert("task-idle-unread", "src/auth/otp.ts");
    expect((await api.diffTask("task-idle-unread")).length).toBe(2);

    // Settings persistence in memory
    const currentSettings = await api.settingsGet();
    expect(currentSettings).toMatchObject({
      defaultBoardView: "columns",
      defaultDiffMode: "unified",
      defaultUseWorktree: false,
      defaultMergeStrategy: "noFf",
      autoCheckUpdates: true,
    });
    const updatedSettings = await api.settingsSet({
      ...currentSettings,
      theme: "light",
      density: "comfortable",
      defaultBoardView: "table",
      defaultDiffMode: "split",
      defaultUseWorktree: true,
      defaultMergeStrategy: "squash",
      autoCheckUpdates: false,
    });
    expect(updatedSettings.theme).toBe("light");
    expect(await api.settingsGet()).toMatchObject({
      density: "comfortable",
      defaultBoardView: "table",
      defaultDiffMode: "split",
      defaultUseWorktree: true,
      defaultMergeStrategy: "squash",
      autoCheckUpdates: false,
    });

    const pruneResult = await api.worktreePrune();
    expect(pruneResult).toEqual({
      removedWorktrees: 1,
      prunedRepos: 3, // 2 seeded local Git workspaces + 1 added above
      errors: [],
    });

    // Raw log path & diagnostics commands
    expect(await api.diagnosticsRawLog("task-idle-unread")).toContain(
      "task-idle-unread.jsonl",
    );
    const diagPaths = await api.diagnosticsPaths();
    expect(diagPaths.dataDir).toContain("Braid");
    expect(diagPaths.logsDir).toContain("logs");
    expect(diagPaths.rawLogsDir).toContain("raw");
    const exportedPath = await api.diagnosticsExport();
    expect(exportedPath).toContain("diagnostics");

    // Provider config persistence and sanitization
    const defaultCfg = await api.providerConfigGet("agy");
    expect(defaultCfg).toEqual({
      processMode: "shared",
      executable: null,
      extraArgs: [],
      env: [],
      enabled: true,
      disabledModels: [],
    });
    const savedCfg = await api.providerConfigSet("agy", {
      enabled: false,
      processMode: "perTask",
      executable: "  D:\\工具 目录\\agy.exe  ",
      extraArgs: [" --verbose ", ""],
      env: [
        { key: " BRAID_LOG ", value: "debug" },
        { key: "   ", value: "ignored" },
      ],
      disabledModels: [
        " gemini-pro-orchestrator ",
        "",
        "claude-sonnet-5-5",
        "gemini-pro-orchestrator",
      ],
    });
    expect(savedCfg).toEqual({
      enabled: false,
      processMode: "perTask",
      executable: "D:\\工具 目录\\agy.exe",
      extraArgs: ["--verbose"],
      env: [{ key: "BRAID_LOG", value: "debug" }],
      disabledModels: ["gemini-pro-orchestrator", "claude-sonnet-5-5"],
    });
    expect(await api.providerConfigGet("agy")).toEqual(savedCfg);

    // Terminal round-trip
    const chunks: string[] = [];
    const termId = await api.terminalOpen("task-idle-unread", 80, 24, (out) =>
      chunks.push(out),
    );
    await api.terminalWrite(termId, "echo hello\n");
    await api.terminalResize(termId, 120, 40);
    await api.terminalClose(termId);
    expect(chunks.join("")).toContain("executed: echo hello");

    // Task update, model/mode changes, rotation, multi-turn itemId uniqueness, and unsubscribe
    const rotated = await api.taskCreate({
      workspaceId: "ws-braid",
      provider: "mock",
      approvalPolicy: "ask",
      useWorktree: true,
      initialPrompt: [],
    });
    await api.taskSetModel(rotated.id, "mock-pro");
    await api.taskSetMode(rotated.id, "accept-edits");
    const patched = await api.taskUpdate(rotated.id, {
      pinned: true,
      unread: false,
    });
    expect(patched.pinned).toBe(true);
    expect(patched.model).toBe("mock-pro");
    expect(patched.mode).toBe("accept-edits");

    // 1st normal prompt rotates to basic-chat; 2nd explicit basic-chat disambiguates itemIds
    const turn1Done = waitForEvent(
      api,
      rotated.id,
      (env) => env.event.type === "turnCompleted",
    );
    await api.taskPrompt(rotated.id, [{ text: { text: "first turn" } }]);
    const turn1Events = await turn1Done;
    const turn1MsgDone = turn1Events.find(
      (e) => e.event.type === "messageDone",
    );

    const turn2Done = waitForEvent(
      api,
      rotated.id,
      (env) => env.event.type === "turnCompleted",
    );
    await api.taskPrompt(rotated.id, [{ text: { text: "/mock basic-chat" } }]);
    const turn2Events = await turn2Done;
    const turn2MsgDone = turn2Events.find(
      (e) => e.event.type === "messageDone",
    );
    expect(turn1MsgDone?.event.type).toBe("messageDone");
    expect(turn2MsgDone?.event.type).toBe("messageDone");
    if (
      turn1MsgDone?.event.type === "messageDone" &&
      turn2MsgDone?.event.type === "messageDone"
    ) {
      expect(turn2MsgDone.event.itemId).not.toBe(turn1MsgDone.event.itemId);
    }

    // Worktree actions + notifications + unsubscribe
    const notifications: string[] = [];
    const unsubNotice = api.onNotification((n) =>
      notifications.push(n.message),
    );
    await api.worktreeMerge(rotated.id, "squash");
    await api.worktreeCommit(rotated.id, "feat: otp");
    await api.worktreeDiscard(rotated.id, true);
    expect(notifications.length).toBeGreaterThanOrEqual(2);
    unsubNotice();
    const countAfterUnsub = notifications.length;
    await api.workspaceOpenExternal("ws-braid", "editor");
    expect(notifications.length).toBe(countAfterUnsub);

    await api.taskDelete(rotated.id);
    await expect(api.taskGet(rotated.id)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("supports project-free scratch sessions without exposing __scratch__ in workspaceList", async () => {
    const api = createMockApi({ speed: 1000 });
    for (const ws of await api.workspaceList()) {
      await api.workspaceRemove(ws.id);
    }
    expect(await api.workspaceList()).toHaveLength(0);

    const scratchTask = await api.taskCreate({
      workspaceId: "",
      provider: "mock",
      approvalPolicy: "ask",
      useWorktree: true,
      initialPrompt: [],
    });
    expect(scratchTask.workspaceId).toBe("__scratch__");
    expect(scratchTask.worktree).toBeNull();
    expect(scratchTask.cwd).toMatch(/scratch$/i);
    expect(await api.workspaceList()).toHaveLength(0);
    await expect(api.workspaceRemove("__scratch__")).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await api.workspaceSearchFiles("__scratch__", "", 10)).toEqual([]);
    const git = await api.gitStatus(scratchTask.id);
    expect(git.branch).toBeNull();
    expect(git.isWorktree).toBe(false);

    const done = waitForEvent(
      api,
      scratchTask.id,
      (env) => env.event.type === "turnCompleted",
    );
    await api.taskPrompt(scratchTask.id, [
      { text: { text: "/mock basic-chat 自由对话" } },
    ]);
    await done;
    await api.taskDelete(scratchTask.id);
  });

  test("taskSetEffort updates task effort, supports clearing to null, and notifies listeners", async () => {
    const api = createMockApi({ speed: 1000 });
    const updates: Array<string | null> = [];
    const unsub = api.onTaskUpdated((task) => {
      if (task.id === "task-idle-unread") updates.push(task.effort);
    });

    await api.taskSetEffort("task-idle-unread", "xHigh");
    expect((await api.taskGet("task-idle-unread")).effort).toBe("xHigh");

    await api.taskSetEffort("task-idle-unread", null);
    expect((await api.taskGet("task-idle-unread")).effort).toBeNull();
    expect(updates).toEqual(["xHigh", null]);
    unsub();
  });

  test("workspaceUpdate renames, changes/clears defaultProvider, pins, archives, and enforces host scoping", async () => {
    const api = createMockApi({ speed: 1000 });
    const initial = await api.workspaceList();
    expect(initial.map((ws) => ws.id)).toEqual(["ws-braid", "ws-erow-api"]);

    await expect(
      api.workspaceUpdate("ws-erow-api", { name: "   " }),
    ).rejects.toMatchObject({ code: "invalid_path" });
    await expect(
      api.workspaceUpdate("ws-erow-api", { defaultProvider: "ssh:dev:codex" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      api.workspaceUpdate("__scratch__", { pinned: true }),
    ).rejects.toMatchObject({ code: "conflict" });

    const updated = await api.workspaceUpdate("ws-erow-api", {
      name: "  Erow API 后端  ",
      defaultProvider: "agy",
      pinned: true,
    });
    expect(updated).toMatchObject({
      id: "ws-erow-api",
      name: "Erow API 后端",
      defaultProvider: "agy",
      pinned: true,
      archived: false,
    });
    expect((await api.workspaceList()).map((ws) => ws.id)).toEqual([
      "ws-erow-api",
      "ws-braid",
    ]);

    const cleared = await api.workspaceUpdate("ws-erow-api", {
      defaultProvider: null,
      archived: true,
    });
    expect(cleared.defaultProvider).toBeNull();
    expect(cleared.pinned).toBe(true);
    expect(cleared.archived).toBe(true);
  });

  test("remote SSH providers support independent providerConfigSet, host toggle memory, and disabledModels", async () => {
    const api = createMockApi({ speed: 1000 });
    const host = {
      id: "remote-1",
      name: "Remote Dev",
      host: "dev-gpu",
      port: 22,
      user: "dev",
      identityFile: null,
      extraSshArgs: [],
      defaultRemoteRoot: "/home/dev/projects",
      agyCommand: "/usr/local/bin/agy",
      codexCommand: null,
      enabled: true,
    };
    await api.sshHostSave(host);
    expect(await api.providerModels("ssh:remote-1:codex")).toHaveLength(2);

    await api.providerConfigSet("ssh:remote-1:codex", {
      processMode: "perTask",
      executable: "/opt/bin/codex",
      extraArgs: ["--verbose"],
      env: [],
      enabled: false,
      disabledModels: ["gpt-5.2-codex"],
    });
    expect(await api.providerModels("ssh:remote-1:codex")).toEqual([]);
    expect(await api.providerModels("ssh:remote-1:agy")).toHaveLength(5);

    // Turning host off then on preserves individual disabled state of remote codex.
    await api.sshHostSave({ ...host, enabled: false });
    expect(await api.providerModels("ssh:remote-1:agy")).toEqual([]);
    await api.sshHostSave({ ...host, enabled: true });
    expect(await api.providerModels("ssh:remote-1:agy")).toHaveLength(5);
    expect(await api.providerModels("ssh:remote-1:codex")).toEqual([]);
    expect(
      (await api.providerConfigGet("ssh:remote-1:codex")).disabledModels,
    ).toEqual(["gpt-5.2-codex"]);
  });

  test("WP-83: SSH host registers remote Pi agent, reports piVersion, and runs remote Pi tasks", async () => {
    const api = createMockApi({ speed: 1000 });
    const host: SshHostConfig = {
      id: "ubuntu-dev",
      name: "Ubuntu Dev",
      host: "ubuntu-dev",
      port: 22,
      user: "dev",
      identityFile: null,
      extraSshArgs: [],
      defaultRemoteRoot: "/home/dev/projects",
      agyCommand: null,
      codexCommand: null,
      piCommand: "/home/dev/.bun/bin/pi",
      enabled: true,
    };

    const testResult = await api.sshHostTest(host);
    expect(testResult.reachable).toBe(true);
    expect(testResult.piVersion).toBe("1.8.0");

    await api.sshHostSave(host);
    const providers = await api.providerList();
    const remotePi = providers.find((p) => p.id === "ssh:ubuntu-dev:pi");
    expect(remotePi).toMatchObject({
      id: "ssh:ubuntu-dev:pi",
      displayName: "Pi · Ubuntu Dev",
      status: "ready",
      version: "1.8.0",
      executable: "/home/dev/.bun/bin/pi",
    });

    const piModels = await api.providerModels("ssh:ubuntu-dev:pi");
    expect(piModels).toHaveLength(3);
    expect(piModels[0]).toMatchObject({
      id: "agy-router/codex/gpt-6-luna",
      isDefault: true,
    });
    expect(piModels[0].efforts.length).toBeGreaterThan(0);

    const remoteWs = await api.workspaceAddRemote(
      host.id,
      "/home/dev/projects/pi-service",
    );
    const [localWs] = await api.workspaceList();

    const piTask = await api.taskCreate({
      workspaceId: remoteWs.id,
      provider: "ssh:ubuntu-dev:pi",
      model: "agy-router/codex/gpt-6-luna",
      effort: "high",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    expect(piTask.provider).toBe("ssh:ubuntu-dev:pi");
    expect(piTask.model).toBe("agy-router/codex/gpt-6-luna");
    expect(piTask.effort).toBe("high");

    const done = waitForEvent(
      api,
      piTask.id,
      (env) => env.event.type === "turnCompleted",
    );
    await api.taskPrompt(piTask.id, [{ text: { text: "check remote pi" } }]);
    await done;
    expect((await api.taskGet(piTask.id)).status).toBe("idle");

    // Cross-host / local mismatch is rejected.
    await expect(
      api.taskCreate({
        workspaceId: localWs.id,
        provider: "ssh:ubuntu-dev:pi",
        approvalPolicy: "ask",
        useWorktree: false,
        initialPrompt: [],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Deleting SSH host cleans up ssh:ubuntu-dev:pi.
    await api.sshHostDelete(host.id);
    expect(
      (await api.providerList()).some((p) => p.id === "ssh:ubuntu-dev:pi"),
    ).toBe(false);
  });

  test("WP-85: SSH host registers remote OpenCode and supports SSH-bound custom ACP agents", async () => {
    const api = createMockApi({ speed: 1000 });
    const host: SshHostConfig = {
      id: "ubuntu-dev",
      name: "Ubuntu Dev",
      host: "ubuntu-dev",
      port: 22,
      user: "dev",
      identityFile: null,
      extraSshArgs: [],
      defaultRemoteRoot: "/home/dev/projects",
      agyCommand: null,
      codexCommand: null,
      opencodeCommand: "/home/dev/.local/bin/opencode",
      piCommand: null,
      enabled: true,
    };

    const testResult = await api.sshHostTest(host);
    expect(testResult.reachable).toBe(true);
    expect(testResult.opencodeVersion).toBe("opencode v2.4.5");

    // Saving a remote custom ACP for an unknown host fails clearly.
    await expect(
      api.customAcpProviderSave({
        id: "hermes",
        displayName: "Hermes",
        command: "/home/dev/.local/bin/hermes",
        args: ["acp"],
        env: [],
        processMode: "shared",
        enabled: true,
        sshHostId: "ubuntu-dev",
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    await api.sshHostSave(host);
    const providers = await api.providerList();
    expect(
      providers.find((p) => p.id === "ssh:ubuntu-dev:opencode"),
    ).toMatchObject({
      id: "ssh:ubuntu-dev:opencode",
      displayName: "OpenCode · Ubuntu Dev",
      status: "ready",
      version: "2.4.5",
      executable: "/home/dev/.local/bin/opencode",
    });

    const ocModels = await api.providerModels("ssh:ubuntu-dev:opencode");
    expect(ocModels.some((m) => m.id === "opencode/big-pickle")).toBe(true);
    expect(
      (await api.providerCheckUpdate("ssh:ubuntu-dev:opencode")).status,
    ).toBe("upToDate");

    // Register remote custom ACP agent `ssh:ubuntu-dev:acp:hermes`.
    const savedHermes = await api.customAcpProviderSave({
      id: "hermes",
      displayName: "Hermes",
      command: "/home/dev/.local/bin/hermes",
      args: ["acp"],
      env: [],
      processMode: "shared",
      enabled: true,
      sshHostId: "ubuntu-dev",
    });
    expect(savedHermes.sshHostId).toBe("ubuntu-dev");
    expect(
      (await api.providerList()).find(
        (p) => p.id === "ssh:ubuntu-dev:acp:hermes",
      ),
    ).toMatchObject({
      id: "ssh:ubuntu-dev:acp:hermes",
      displayName: "Hermes",
      status: "ready",
    });
    expect(
      await api.providerModels("ssh:ubuntu-dev:acp:hermes"),
    ).toContainEqual(expect.objectContaining({ id: "acp-standard" }));

    // Provider config updates work on ssh:ubuntu-dev:acp:hermes.
    await api.providerConfigSet("ssh:ubuntu-dev:acp:hermes", {
      ...(await api.providerConfigGet("ssh:ubuntu-dev:acp:hermes")),
      disabledModels: ["acp-standard"],
    });
    expect(
      (await api.providerConfigGet("ssh:ubuntu-dev:acp:hermes")).disabledModels,
    ).toEqual(["acp-standard"]);

    // Running tasks work for both ssh:ubuntu-dev:opencode and ssh:ubuntu-dev:acp:hermes.
    const remoteWs = await api.workspaceAddRemote(
      host.id,
      "/home/dev/projects/hermes-app",
    );
    const ocTask = await api.taskCreate({
      workspaceId: remoteWs.id,
      provider: "ssh:ubuntu-dev:opencode",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    expect(ocTask.provider).toBe("ssh:ubuntu-dev:opencode");

    const hermesTask = await api.taskCreate({
      workspaceId: remoteWs.id,
      provider: "ssh:ubuntu-dev:acp:hermes",
      approvalPolicy: "ask",
      useWorktree: false,
      initialPrompt: [],
    });
    expect(hermesTask.provider).toBe("ssh:ubuntu-dev:acp:hermes");

    // Disabling host disables both remote opencode and remote custom ACP.
    await api.sshHostSave({ ...host, enabled: false });
    expect(await api.providerModels("ssh:ubuntu-dev:opencode")).toEqual([]);
    expect(await api.providerModels("ssh:ubuntu-dev:acp:hermes")).toEqual([]);

    // Re-enabling host restores them; deleting host unregisters both while keeping custom ACP definition.
    await api.sshHostSave({ ...host, enabled: true });
    await api.sshHostDelete(host.id);
    const afterDelete = await api.providerList();
    expect(afterDelete.some((p) => p.id === "ssh:ubuntu-dev:opencode")).toBe(
      false,
    );
    expect(afterDelete.some((p) => p.id === "ssh:ubuntu-dev:acp:hermes")).toBe(
      false,
    );
    expect(
      (await api.customAcpProviderList()).some((c) => c.id === "hermes"),
    ).toBe(true);
    await api.customAcpProviderDelete("hermes");
    expect(await api.customAcpProviderList()).toEqual([]);
  });

  test("supports seeded and dynamic multi-agent comparisons (create, adopt, discard, delete)", async () => {
    const api = createMockApi({ speed: 1000 });

    // Pre-seeded demo comparison exists out of the box.
    const initial = await api.compareList();
    expect(initial.some((item) => item.id === "cmp-demo-otp")).toBe(true);
    const seeded = await api.compareGet("cmp-demo-otp");
    expect(seeded.entries).toHaveLength(2);
    expect(seeded.status).toBe("active");

    // Validation rejects < 2 or > 4 candidates.
    await expect(
      api.compareCreate({
        workspaceId: "ws-braid",
        approvalPolicy: "ask",
        useWorktree: true,
        initialPrompt: [{ text: { text: "测试单候选" } }],
        candidates: [{ provider: "agy" }],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Create 2-candidate comparison with shared base branch and isolated worktrees.
    const created = await api.compareCreate({
      workspaceId: "ws-braid",
      title: "重构缓存层",
      approvalPolicy: "ask",
      useWorktree: true,
      baseBranch: "main",
      initialPrompt: [{ text: { text: "请实现线程安全的 LRU 缓存" } }],
      candidates: [
        { provider: "agy", model: "gemini-4-neon", effort: "high" },
        { provider: "codex", model: "gpt-5.3-codex", effort: "medium" },
      ],
    });
    expect(created.entries).toHaveLength(2);
    expect(created.baseBranch).toBe("main");
    expect(created.status).toBe("active");

    // Wait for both candidate tasks to reach idle.
    await Promise.all(
      created.entries.map((entry) =>
        waitForEvent(
          api,
          entry.taskId,
          (env) => env.event.type === "turnCompleted",
        ),
      ),
    );

    const winnerId = created.entries[0].taskId;
    const loserId = created.entries[1].taskId;
    const adopted = await api.compareAdopt({
      comparisonId: created.id,
      winnerTaskId: winnerId,
      mergeStrategy: "noFf",
      cleanupWinnerWorktree: true,
      discardLosers: true,
      archiveLosers: true,
    });
    expect(adopted.comparison.status).toBe("adopted");
    expect(adopted.comparison.winnerTaskId).toBe(winnerId);
    expect(adopted.warnings).toEqual([]);
    expect((await api.taskGet(winnerId)).worktree).toBeNull();
    expect((await api.taskGet(loserId)).worktree).toBeNull();
    expect((await api.taskGet(loserId)).archived).toBe(true);

    // Discard seeded comparison.
    const discarded = await api.compareDiscard({
      comparisonId: "cmp-demo-otp",
      archiveTasks: true,
    });
    expect(discarded.comparison.status).toBe("discarded");
    for (const entry of discarded.comparison.entries) {
      const task = await api.taskGet(entry.taskId);
      expect(task.worktree).toBeNull();
      expect(task.archived).toBe(true);
    }

    // Delete comparison along with its tasks.
    await api.compareDelete(created.id, true);
    await expect(api.compareGet(created.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(api.taskGet(winnerId)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("v1.18 workspaceUpdate project defaults & settingsSet worktreeRoot/customShortcuts validation", async () => {
    const api = createMockApi({ speed: 1000 });

    // Project defaults set, partial omit, and explicit null clear.
    const setDefaults = await api.workspaceUpdate("ws-braid", {
      defaultProvider: "codex",
      defaultModel: "gpt-5.3-codex",
      defaultEffort: "xHigh",
      defaultApprovalPolicy: "autoEdit",
      defaultUseWorktree: true,
    });
    expect(setDefaults).toMatchObject({
      defaultProvider: "codex",
      defaultModel: "gpt-5.3-codex",
      defaultEffort: "xHigh",
      defaultApprovalPolicy: "autoEdit",
      defaultUseWorktree: true,
    });

    // Omitting fields preserves them.
    const partial = await api.workspaceUpdate("ws-braid", {
      name: "Braid Pro",
    });
    expect(partial.name).toBe("Braid Pro");
    expect(partial.defaultModel).toBe("gpt-5.3-codex");
    expect(partial.defaultEffort).toBe("xHigh");
    expect(partial.defaultApprovalPolicy).toBe("autoEdit");
    expect(partial.defaultUseWorktree).toBe(true);

    // Passing null clears each default back to unset.
    const cleared = await api.workspaceUpdate("ws-braid", {
      defaultModel: null,
      defaultEffort: null,
      defaultApprovalPolicy: null,
      defaultUseWorktree: null,
    });
    expect(cleared.defaultModel ?? null).toBeNull();
    expect(cleared.defaultEffort ?? null).toBeNull();
    expect(cleared.defaultApprovalPolicy ?? null).toBeNull();
    expect(cleared.defaultUseWorktree ?? null).toBeNull();

    // settingsSet validates worktreeRoot & persists customShortcuts.
    const current = await api.settingsGet();
    expect(current.worktreeRoot).toBeNull();
    expect(current.customShortcuts).toEqual({});

    await expect(
      api.settingsSet({ ...current, worktreeRoot: "relative/worktrees" }),
    ).rejects.toMatchObject({ code: "invalid_path" });
    await expect(
      api.settingsSet({ ...current, worktreeRoot: "D:\\wt\\..\\escape" }),
    ).rejects.toMatchObject({ code: "invalid_path" });

    const saved = await api.settingsSet({
      ...current,
      worktreeRoot: "  D:\\自定义 Worktrees\\braid  ",
      customShortcuts: { "shell.palette": "Ctrl+Shift+P" },
    });
    expect(saved.worktreeRoot).toBe("D:\\自定义 Worktrees\\braid");
    expect(saved.customShortcuts).toEqual({
      "shell.palette": "Ctrl+Shift+P",
    });

    const resetRoot = await api.settingsSet({ ...saved, worktreeRoot: "   " });
    expect(resetRoot.worktreeRoot).toBeNull();
  });
});

test("mock custom ACP definitions stay in sync with the Provider catalog", async () => {
  const api = createMockApi();
  const input = {
    id: "devbox",
    displayName: "Devbox ACP",
    command: "devbox-acp",
    args: ["--stdio"],
    env: [],
    processMode: "shared",
    enabled: true,
  } as const;
  const config = { ...input, args: [...input.args], env: [] };
  await expect(api.customAcpProviderList()).resolves.toEqual([]);
  await expect(
    api.customAcpProviderSave({ ...config, id: "Invalid:ID" }),
  ).rejects.toMatchObject({
    code: "invalid_path",
  });
  await expect(api.customAcpProviderSave(config)).resolves.toEqual(config);
  expect(await api.providerList()).toContainEqual(
    expect.objectContaining({
      id: "acp:devbox",
      status: "ready",
      displayName: "Devbox ACP",
    }),
  );
  expect(await api.providerModels("acp:devbox")).toContainEqual(
    expect.objectContaining({
      id: "acp-standard",
    }),
  );

  const overrides = await api.providerConfigGet("acp:devbox");
  await api.providerConfigSet("acp:devbox", {
    ...overrides,
    enabled: false,
    processMode: "perTask",
    disabledModels: ["acp-standard"],
  });
  await expect(api.providerProbe("acp:devbox")).resolves.toMatchObject({
    statusDetail: "已停用",
  });
  await expect(api.customAcpProviderList()).resolves.toEqual([
    { ...config, enabled: false, processMode: "perTask" },
  ]);
  await api.customAcpProviderSave({ ...config, displayName: "Devbox Edited" });
  expect((await api.providerConfigGet("acp:devbox")).disabledModels).toEqual([
    "acp-standard",
  ]);
  await expect(api.providerProbe("acp:devbox")).resolves.toMatchObject({
    status: "ready",
    displayName: "Devbox Edited",
  });
  await api.customAcpProviderDelete("devbox");
  await expect(api.customAcpProviderList()).resolves.toEqual([]);
  expect((await api.providerList()).some(({ id }) => id === "acp:devbox")).toBe(
    false,
  );
});
