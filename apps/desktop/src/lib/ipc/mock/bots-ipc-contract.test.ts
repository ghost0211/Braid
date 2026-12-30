import type {
  BotMemorySaveInput,
  BotPlanConfirmInput,
  BotRunAcceptInput,
  BotRunReconcileInput,
  BotRunStartInput,
  BotSaveInput,
} from "@braid/protocol-ts";
import { beforeEach, describe, expect, test, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  Channel: class MockChannel {
    onmessage: unknown;
    constructor(fn: unknown) {
      this.onmessage = fn;
    }
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { createMockApi } from "../mock";
import { tauriApi } from "../tauri";
import type { BraidApi } from "../types";

const BOT_METHOD_NAMES: ReadonlyArray<keyof BraidApi> = [
  "botList",
  "botGet",
  "botSave",
  "botMemoryGet",
  "botMemorySave",
  "botRunStart",
  "botRunList",
  "botRunGet",
  "botPlanConfirm",
  "botRunCancel",
  "botStopAll",
  "botRunAccept",
  "botRunReconcile",
];

describe("WP-154 / WP-162A Bot IPC contract mapping (tauriApi <-> mockApi <-> BraidApi)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue({});
  });

  test("tauriApi and createMockApi expose all 13 Bot methods in lockstep", () => {
    const mock = createMockApi({ bots: { seedDefault: false } });
    for (const method of BOT_METHOD_NAMES) {
      expect(typeof tauriApi[method]).toBe("function");
      expect(typeof mock[method]).toBe("function");
    }
  });

  test("all 13 tauriApi Bot methods invoke exact Tauri command names and argument keys", async () => {
    await tauriApi.botList();
    expect(invokeMock).toHaveBeenLastCalledWith("bot_list", {
      includeArchived: false,
    });

    await tauriApi.botList(true);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_list", {
      includeArchived: true,
    });

    await tauriApi.botGet("bot-01");
    expect(invokeMock).toHaveBeenLastCalledWith("bot_get", {
      botId: "bot-01",
    });

    const saveInput: BotSaveInput = {
      id: null,
      expectedRevision: null,
      name: "交接检查员",
      avatar: "clipboardCheck",
      purpose: "核对交接证据",
      rules: "不改 STATUS",
      workspaceId: "ws-braid",
      coordinator: {
        key: "coordinator",
        provider: "agy",
        model: "gemini-4-neon",
        effort: "high",
      },
      workers: [],
      limits: {
        maxWorkers: 3,
        maxParallel: 2,
        timeoutMinutes: 30,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    };
    await tauriApi.botSave(saveInput);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_save", {
      input: saveInput,
    });

    await tauriApi.botMemoryGet("bot-01");
    expect(invokeMock).toHaveBeenLastCalledWith("bot_memory_get", {
      botId: "bot-01",
    });

    const memSaveInput: BotMemorySaveInput = {
      botId: "bot-01",
      markdown: "保留 STATUS 给合并者。\n",
      expectedRevision:
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    };
    await tauriApi.botMemorySave(memSaveInput);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_memory_save", {
      input: memSaveInput,
    });

    const startInput: BotRunStartInput = {
      botId: "bot-01",
      requestId: "req-01",
      mode: "plan",
      goal: "核对 WP-152",
      expectedProfileRevision: 1,
      expectedMemoryRevision:
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    };
    await tauriApi.botRunStart(startInput);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_start", {
      input: startInput,
    });

    await tauriApi.botRunList("bot-01");
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_list", {
      botId: "bot-01",
      cursor: null,
      limit: null,
    });

    await tauriApi.botRunList(
      "bot-01",
      { createdAt: 1_796_364_000_000, id: "run-99" },
      25,
    );
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_list", {
      botId: "bot-01",
      cursor: { createdAt: 1_796_364_000_000, id: "run-99" },
      limit: 25,
    });

    await tauriApi.botRunGet("run-01");
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_get", {
      runId: "run-01",
    });

    const confirmInput: BotPlanConfirmInput = {
      runId: "run-01",
      expectedRevision: 2,
      items: [
        {
          id: "item-1",
          title: "核对任务卡",
          targetKey: "reviewer",
          prompt: "逐条检查证据",
        },
      ],
    };
    await tauriApi.botPlanConfirm(confirmInput);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_plan_confirm", {
      input: confirmInput,
    });

    await tauriApi.botRunCancel("run-01");
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_cancel", {
      runId: "run-01",
    });

    await tauriApi.botStopAll();
    expect(invokeMock).toHaveBeenLastCalledWith("bot_stop_all");

    const acceptInput: BotRunAcceptInput = {
      runId: "run-01",
      expectedRevision: 4,
    };
    await tauriApi.botRunAccept(acceptInput);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_accept", {
      input: acceptInput,
    });

    const reprobeInput: BotRunReconcileInput = {
      runId: "run-01",
      expectedRevision: 5,
      action: "reprobe",
    };
    await tauriApi.botRunReconcile(reprobeInput);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_reconcile", {
      input: reprobeInput,
    });

    const confirmStoppedInput: BotRunReconcileInput = {
      runId: "run-01",
      expectedRevision: 6,
      action: "confirmStopped",
    };
    await tauriApi.botRunReconcile(confirmStoppedInput);
    expect(invokeMock).toHaveBeenLastCalledWith("bot_run_reconcile", {
      input: confirmStoppedInput,
    });

    expect(invokeMock).toHaveBeenCalledTimes(16);
  });
});
