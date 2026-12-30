import type {
  BotId,
  BotRunId,
  ProviderInfo,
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
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { createMockApi } from "../../lib/ipc/mock";
import {
  selectIsRunDetailStaleRejected,
  selectIsRunPlanActionBlocked,
  useBotsStore,
} from "../../stores/bots";
import { useProvidersStore } from "../../stores/providers";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { useWorkspacesStore } from "../../stores/workspaces";
import { createBotShellSyncController } from "../bot-shell/sync";
import { BotPlanConfirmCard } from "./BotPlanConfirmCard";
import { BotsView, type BotWorkspaceTab } from "./BotsView";

function MountedBotsWorkspace({
  initialBotId,
  initialRunId,
  initialTab = "chat",
  workspaces,
  providers,
}: {
  initialBotId: BotId | null;
  initialRunId: BotRunId | null;
  initialTab?: BotWorkspaceTab;
  workspaces: readonly Workspace[];
  providers: readonly ProviderInfo[];
}) {
  const [botId, setBotId] = useState<BotId | null>(initialBotId);
  const [runId, setRunId] = useState<BotRunId | null>(initialRunId);
  const [tab, setTab] = useState<BotWorkspaceTab>(initialTab);
  return (
    <TooltipProvider>
      <BotsView
        tab={tab}
        botId={botId}
        runId={runId}
        onSelectBot={setBotId}
        onSelectRun={setRunId}
        onTabChange={setTab}
        onOpenTask={() => undefined}
        workspaces={workspaces}
        providers={providers}
        enableAutoPolling={false}
      />
      <ToastViewport />
    </TooltipProvider>
  );
}

describe("WP-188 Bots detail hydration, live broker enrichment (P2-29), and stale retry guard (P1-05)", () => {
  let unbindAppearance: (() => void) | undefined;

  beforeEach(async () => {
    localStorage.clear();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useBotsStore.getState().reset();
    await useSettingsStore.getState().save({
      locale: "zh-CN",
      theme: "dark",
      onboarded: true,
    });
    unbindAppearance = bindAppearance();
  });

  afterEach(async () => {
    vi.useRealTimers();
    unbindAppearance?.();
    unbindAppearance = undefined;
    cleanup();
    useBotsStore.getState().setApi(null);
    useBotsStore.getState().reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await useSettingsStore.getState().save({ locale: "zh-CN", theme: "dark" });
    localStorage.clear();
  });

  async function setupBotAndRun(options?: { cancelOnBackend?: boolean }) {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "WP-188 Hydration Bot",
      avatar: "bot",
      purpose: "Verify live broker enrichment and stale detail retry guard",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });
    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    useBotsStore.getState().setApi(mock);

    const run = await mock.botRunStart({
      botId: bot.id,
      requestId: "wp188-req",
      mode: "plan",
      goal: "[mock:async-plan] [mock:silent-async] hydration check",
      expectedProfileRevision: bot.revision,
      expectedMemoryRevision: bot.memoryRevision,
    });
    if (options?.cancelOnBackend) {
      await mock.botRunCancel(run.id);
    }
    return { mock, workspaces, providers, bot, run };
  }

  test.each([
    { tab: "chat" as const, kind: "approval" as const },
    { tab: "chat" as const, kind: "question" as const },
    { tab: "runs" as const, kind: "approval" as const },
    { tab: "runs" as const, kind: "question" as const },
  ])(
    "WP-188 P2-29 UI ($tab / $kind): hydrates active run in 1 call during live broker enrichment and preserves pendingCount === 1",
    async ({ tab, kind }) => {
      const { mock, workspaces, providers, bot, run } = await setupBotAndRun();
      const step = run.steps[0];
      expect(step.status).toBe("running");

      const origList = mock.botList.bind(mock);
      const origGet = mock.botRunGet.bind(mock);
      vi.spyOn(mock, "botList").mockImplementation(async (include) => {
        const summaries = await origList(include);
        const summary = summaries.find((s) => s.id === bot.id);
        if (summary?.currentRun?.id === run.id) {
          summary.pendingActions.push({
            kind,
            botId: bot.id,
            runId: run.id,
            stepId: step.id,
            taskId: step.taskId,
            turnId: step.turnId,
            requestId: `req-live-${kind}`,
            createdAt: run.updatedAt,
          });
          summary.pendingCount += 1;
          summary.pendingKind = kind;
          summary.currentRun.pendingCount += 1;
          summary.currentRun.pendingKind = kind;
        }
        return summaries;
      });

      await useBotsStore
        .getState()
        .refreshSummaries(undefined, { skipDetailSync: true });
      expect(useBotsStore.getState().runsById[run.id]).toBeUndefined();

      let calls = 0;
      vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
        if (key !== run.id) return origGet(key);
        calls += 1;
        await new Promise((r) => setTimeout(r, 3));
        return origGet(key);
      });

      const controller = createBotShellSyncController({
        client: mock,
        pollIntervalMs: 3000,
      });
      controller.start();
      try {
        render(
          <MountedBotsWorkspace
            initialBotId={bot.id}
            initialRunId={run.id}
            initialTab={tab}
            workspaces={workspaces}
            providers={providers}
          />,
        );

        await waitFor(() => {
          expect(useBotsStore.getState().runsById[run.id]?.status).toBe(
            "planning",
          );
        });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 40));
        });

        const state = useBotsStore.getState();
        const summary = state.summaries.find((s) => s.id === bot.id);
        const pageItem = state.runsPagesByBot[bot.id]?.items.find(
          (item) => item.id === run.id,
        );
        expect(calls).toBe(1);
        expect(state.runLoadingById[run.id]).toBe(false);
        expect(state.runErrorById[run.id]).toBeNull();
        expect(summary?.pendingCount).toBe(1);
        expect(summary?.pendingKind).toBe(kind);
        expect(summary?.pendingActions).toHaveLength(1);
        expect(summary?.currentRun?.pendingCount).toBe(1);
        expect(summary?.currentRun?.pendingKind).toBe(kind);
        expect(pageItem?.pendingCount).toBe(1);
        expect(pageItem?.pendingKind).toBe(kind);
        expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
      } finally {
        controller.dispose();
      }
    },
  );

  test.each(["chat", "runs"] as const)(
    "WP-188 P1-05 UI (%s): persistent stale responses stop at 2 calls without loop, surface manual Retry recovery, and unblock on version advance",
    async (tab) => {
      const { mock, workspaces, providers, bot, run } = await setupBotAndRun({
        cancelOnBackend: true,
      });
      const staleSnapshot = structuredClone(run);

      await useBotsStore
        .getState()
        .refreshSummaries(undefined, { skipDetailSync: true });
      expect(useBotsStore.getState().runsById[run.id]).toBeUndefined();

      const origGet = mock.botRunGet.bind(mock);
      let calls = 0;
      let serveStale = true;
      vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
        if (key !== run.id) return origGet(key);
        calls += 1;
        if (calls > 12) throw new Error("test safety cut-off");
        await new Promise((r) => setTimeout(r, 3));
        return serveStale ? structuredClone(staleSnapshot) : origGet(key);
      });

      const controller = createBotShellSyncController({
        client: mock,
        pollIntervalMs: 3000,
      });
      controller.start();
      try {
        render(
          <MountedBotsWorkspace
            initialBotId={bot.id}
            initialRunId={run.id}
            initialTab={tab}
            workspaces={workspaces}
            providers={providers}
          />,
        );

        await screen.findByRole("tab", { name: "任务" });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 120));
        });

        // Must stop after initial + 1 inline reprobe (2 calls), never adopt stale planning,
        // and surface an explicit manual Retry control cleanly.
        const stateAfterStale = useBotsStore.getState();
        expect(calls).toBe(2);
        expect(stateAfterStale.runsById[run.id]).toBeUndefined();
        expect(stateAfterStale.runLoadingById[run.id]).toBe(false);
        expect(stateAfterStale.runErrorById[run.id] ?? null).toBeNull();
        expect(selectIsRunDetailStaleRejected(stateAfterStale, run.id)).toBe(
          true,
        );

        const banner = await screen.findByTestId("bot-run-stale-detail-banner");
        const retryBtn = within(banner).getByRole("button", {
          name: "重试刷新详情",
        });
        expect(retryBtn).toBeTruthy();

        // Clicking manual Retry clears stale-rejected state and recovers immediately once backend catches up.
        serveStale = false;
        fireEvent.click(retryBtn);

        await waitFor(() => {
          expect(useBotsStore.getState().runsById[run.id]?.status).toBe(
            "cancelled",
          );
        });
        expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
        expect(
          selectIsRunDetailStaleRejected(useBotsStore.getState(), run.id),
        ).toBe(false);
        expect(calls).toBe(3);
      } finally {
        controller.dispose();
      }
    },
  );

  test("WP-188 P1-05 UI: staleOnce recovers on 2nd call, and version bump unblocks auto-hydration in both Chat and Runs tabs", async () => {
    const { mock, workspaces, providers, bot, run } = await setupBotAndRun({
      cancelOnBackend: true,
    });
    const staleSnapshot = structuredClone(run);

    await useBotsStore
      .getState()
      .refreshSummaries(undefined, { skipDetailSync: true });

    const origGet = mock.botRunGet.bind(mock);
    let calls = 0;
    vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
      if (key !== run.id) return origGet(key);
      calls += 1;
      await new Promise((r) => setTimeout(r, 3));
      if (calls === 1) return structuredClone(staleSnapshot);
      return origGet(key);
    });

    const controller = createBotShellSyncController({
      client: mock,
      pollIntervalMs: 3000,
    });
    controller.start();
    try {
      const { unmount } = render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          initialRunId={run.id}
          initialTab="chat"
          workspaces={workspaces}
          providers={providers}
        />,
      );

      await waitFor(() => {
        expect(useBotsStore.getState().runsById[run.id]?.status).toBe(
          "cancelled",
        );
      });
      expect(calls).toBe(2);
      expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
      unmount();
    } finally {
      controller.dispose();
    }

    // Version advance unblocks auto-hydration in Runs tab when prior fingerprint was stale-rejected.
    useBotsStore.getState().reset();
    useBotsStore.getState().setApi(mock);
    await useBotsStore
      .getState()
      .refreshSummaries(undefined, { skipDetailSync: true });

    let runsCalls = 0;
    let returnStale = true;
    vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
      if (key !== run.id) return origGet(key);
      runsCalls += 1;
      await new Promise((r) => setTimeout(r, 3));
      if (returnStale) return structuredClone(staleSnapshot);
      const latest = await origGet(key);
      return {
        ...latest,
        revision: latest.revision + 1,
        updatedAt: latest.updatedAt + 500,
      };
    });

    render(
      <MountedBotsWorkspace
        initialBotId={bot.id}
        initialRunId={run.id}
        initialTab="runs"
        workspaces={workspaces}
        providers={providers}
      />,
    );

    await screen.findByTestId("bot-run-stale-detail-banner");
    expect(runsCalls).toBe(2);
    expect(
      selectIsRunDetailStaleRejected(useBotsStore.getState(), run.id),
    ).toBe(true);

    // Advance authoritative summary & page to rev+1 -> unblocks stale-rejected guard automatically.
    returnStale = false;
    act(() => {
      useBotsStore.setState((state) => {
        const existingPage = state.runsPagesByBot[bot.id];
        return {
          summaries: state.summaries.map((s) =>
            s.id === bot.id && s.currentRun
              ? {
                  ...s,
                  currentRun: {
                    ...s.currentRun,
                    revision: s.currentRun.revision + 1,
                    updatedAt: s.currentRun.updatedAt + 500,
                  },
                }
              : s,
          ),
          runsPagesByBot: {
            ...state.runsPagesByBot,
            [bot.id]: existingPage
              ? {
                  ...existingPage,
                  items: existingPage.items.map((item) =>
                    item.id === run.id
                      ? {
                          ...item,
                          revision: item.revision + 1,
                          updatedAt: item.updatedAt + 500,
                        }
                      : item,
                  ),
                }
              : undefined,
          },
        };
      });
    });

    await waitFor(() => {
      expect(useBotsStore.getState().runsById[run.id]?.status).toBe(
        "cancelled",
      );
    });
    expect(runsCalls).toBe(3);
    expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
  });

  test("WP-188 P1-05 controller handoff: bounded exponential backoff retries 1 call per tick, reconciles summary on attempt 2, exhausts cleanly, and recovers on manual Retry", async () => {
    const { mock, workspaces, providers, bot, run } = await setupBotAndRun({
      cancelOnBackend: true,
    });
    const staleSnapshot = structuredClone(run);

    await useBotsStore
      .getState()
      .refreshSummaries(undefined, { skipDetailSync: true });

    vi.useFakeTimers();

    const origGet = mock.botRunGet.bind(mock);
    const listSpy = vi.spyOn(mock, "botList");
    let getCalls = 0;
    let serveStale = true;
    vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
      if (key !== run.id) return origGet(key);
      getCalls += 1;
      return serveStale ? structuredClone(staleSnapshot) : origGet(key);
    });

    const controller = createBotShellSyncController({
      client: mock,
      pollIntervalMs: 3000,
      detailRetryBaseDelayMs: 1000,
      maxDetailRetries: 5,
      skipInitialRefresh: true,
    });
    controller.start();

    try {
      render(
        <MountedBotsWorkspace
          initialBotId={bot.id}
          initialRunId={run.id}
          initialTab="chat"
          workspaces={workspaces}
          providers={providers}
        />,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      // Initial load + 1 inline reprobe = 2 calls; backoff timer armed at 1s.
      expect(getCalls).toBe(2);
      expect(
        selectIsRunDetailStaleRejected(useBotsStore.getState(), run.id),
      ).toBe(true);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(true);
      const listCallsBeforeBackoff = listSpy.mock.calls.length;

      // Tick 1 (+1s): 1 fetch only (no duplicate inline reprobe).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(getCalls).toBe(3);
      expect(controller.getDebugState().detailRetryAttempts).toBe(1);

      // Tick 2 (+2s): 1 fetch + 1 summary reconciliation because runErrorById is null.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(getCalls).toBe(4);
      expect(controller.getDebugState().detailRetryAttempts).toBe(2);
      expect(listSpy.mock.calls.length).toBeGreaterThan(listCallsBeforeBackoff);

      // Remaining ticks (+4s, +8s, +16s) -> exhausts at 5 attempts (2 + 5 = 7 total calls).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000 + 8_000 + 16_000 + 500);
      });
      expect(getCalls).toBe(7);
      expect(controller.getDebugState().detailRetryExhausted).toBe(true);
      expect(controller.getDebugState().hasDetailRetryTimer).toBe(false);
      expect(useBotsStore.getState().runDetailRetryExhaustedById[run.id]).toBe(
        true,
      );

      // Idle window of 60s -> 0 extra calls.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getCalls).toBe(7);

      // Manual Retry recovers immediately.
      serveStale = false;
      const banner = screen.getByTestId("bot-run-stale-detail-banner");
      const retryBtn = within(banner).getByRole("button", {
        name: "重试刷新详情",
      });
      await act(async () => {
        fireEvent.click(retryBtn);
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(useBotsStore.getState().runsById[run.id]?.status).toBe(
        "cancelled",
      );
      expect(getCalls).toBe(8);
      expect(screen.queryByTestId("bot-run-stale-detail-banner")).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  test.each(["late", "lateBeforePostStop", "success", "noPrior"] as const)(
    "WP-190 P2-31 UI (%s): stopAll button never re-displays plan confirmation or enables confirm button when pre-stop background detail resolves late",
    async (mode) => {
      const mock = createMockApi({
        bots: {
          seedDefault: false,
          asyncTransitionDelayMs: null,
          emitAsyncTaskEvents: false,
        },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const bot = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: "WP-190 StopAll UI Bot",
        avatar: "bot",
        purpose: "Verify stopAll button suppresses late pre-stop awaitingPlan",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [{ key: "reviewer", provider: "codex" }],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 20,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      useWorkspacesStore.setState({ workspaces });
      useProvidersStore.setState({ providers });
      const store = useBotsStore.getState;
      store().setApi(mock);

      const run = await store().startRun(
        bot.id,
        "plan",
        "[mock:async-plan] [mock:silent-async] delayed approval",
      );
      const id = run.id;

      const controller = createBotShellSyncController({
        client: mock,
        pollIntervalMs: 30_000,
      });
      controller.start();

      let releasePreStop!: () => void;
      const preStopGate = new Promise<void>((resolve) => {
        releasePreStop = resolve;
      });
      let releasePostStop!: () => void;
      const postStopGate = new Promise<void>((resolve) => {
        releasePostStop = resolve;
      });
      let stopping = false;
      let captured = "";
      let after = 0;

      try {
        render(
          <MountedBotsWorkspace
            initialBotId={bot.id}
            initialRunId={id}
            workspaces={workspaces}
            providers={providers}
          />,
        );
        const stopButton = (
          await screen.findAllByRole("button", { name: "停止全部 Bot" })
        )[0];
        await waitFor(() =>
          expect(store().runsPagesByBot[bot.id]?.loading).toBe(false),
        );

        const origGet = mock.botRunGet.bind(mock);
        const origList = mock.botList.bind(mock);
        vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
          if (key !== id) return origGet(key);
          const isPreStop = !stopping;
          const snapshot = await origGet(key);
          if (isPreStop) {
            captured = snapshot.status;
            await preStopGate;
          } else {
            after += 1;
            if (mode === "lateBeforePostStop") {
              await postStopGate;
            }
          }
          return snapshot;
        });
        vi.spyOn(mock, "botList").mockImplementation(async (include) => {
          if (stopping && mode !== "success") {
            throw new Error("post-stop list unavailable");
          }
          return origList(include);
        });

        if (mode !== "noPrior") {
          expect(mock.advanceAsyncTransitions(id)).toBe(1);
          await act(async () => {
            controller.triggerRefresh();
          });
          await waitFor(() => expect(captured).toBe("awaitingPlan"));
        }

        stopping = true;
        await act(async () => {
          fireEvent.click(stopButton);
        });
        await waitFor(() =>
          expect(store().lastStopReport?.requestedCount).toBe(1),
        );
        expect((await origGet(id)).status).toBe("cancelled");

        if (mode === "lateBeforePostStop") {
          await waitFor(() => expect(after).toBe(1));
          // Release stale pre-stop awaitingPlan while post-stop botRunGet is still pending.
          await act(async () => {
            releasePreStop();
          });
          const planDuringPending = screen.queryByRole("region", {
            name: "待确认执行计划",
          });
          expect(planDuringPending).toBeNull();
          expect(store().runsById[id]?.status).toBe("planning");

          await act(async () => {
            releasePostStop();
          });
        } else {
          await act(async () => {
            releasePreStop();
          });
        }

        await waitFor(() =>
          expect(store().runsById[id]?.status).toBe("cancelled"),
        );
        const plan = screen.queryByRole("region", { name: "待确认执行计划" });
        const confirmButton = plan
          ? within(plan).queryByRole("button", { name: /确认并派发/ })
          : null;
        expect(plan).toBeNull();
        expect(
          Boolean(confirmButton) && !confirmButton?.hasAttribute("disabled"),
        ).toBe(false);
        expect(after).toBe(1);
        expect(store().runLoadingById[id]).toBe(false);
      } finally {
        controller.dispose();
        await act(async () => {
          releasePreStop();
          releasePostStop();
        });
      }
    },
  );

  test.each([
    { tab: "chat" as const, mode: "slowDetail" as const },
    { tab: "chat" as const, mode: "errorDetail" as const },
    { tab: "chat" as const, mode: "listError" as const },
    { tab: "chat" as const, mode: "slowList" as const },
    { tab: "chat" as const, mode: "normal" as const },
    { tab: "runs" as const, mode: "slowDetail" as const },
    { tab: "runs" as const, mode: "errorDetail" as const },
    { tab: "runs" as const, mode: "listError" as const },
    { tab: "runs" as const, mode: "slowList" as const },
    { tab: "runs" as const, mode: "normal" as const },
  ])(
    "WP-192 P2-33 ($tab / $mode): stopAll immediately blocks already-open plan confirmation in UI and store without mutating cached detail",
    async ({ tab, mode }) => {
      const mock = createMockApi({
        bots: {
          seedDefault: false,
          asyncTransitionDelayMs: null,
          emitAsyncTaskEvents: false,
        },
      });
      const workspaces = await mock.workspaceList();
      const providers = await mock.providerList();
      const botA = await mock.botSave({
        id: null,
        expectedRevision: null,
        name: "WP-192 Open Plan Bot",
        avatar: "bot",
        purpose: "Verify stopAll blocks cached awaitingPlan confirmation",
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [{ key: "reviewer", provider: "codex" }],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 20,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

      useWorkspacesStore.setState({ workspaces });
      useProvidersStore.setState({ providers });
      const store = useBotsStore.getState;
      store().setApi(mock);

      const run = await store().startRun(botA.id, "plan", "visible approval");
      const id = run.id;
      const planItemsPayload = (run.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      }));
      expect(planItemsPayload.length).toBeGreaterThan(0);

      const controller = createBotShellSyncController({
        client: mock,
        pollIntervalMs: 30_000,
      });
      controller.start();

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let released = false;
      const releaseGate = () => {
        if (!released) {
          released = true;
          release();
        }
      };

      try {
        render(
          <MountedBotsWorkspace
            initialBotId={botA.id}
            initialRunId={id}
            initialTab={tab}
            workspaces={workspaces}
            providers={providers}
          />,
        );

        const stopButton = (
          await screen.findAllByRole("button", { name: "停止全部 Bot" })
        )[0];
        await waitFor(() =>
          expect(store().runsPagesByBot[botA.id]?.loading).toBe(false),
        );
        await screen.findByRole("region", { name: "待确认执行计划" });

        const origGet = mock.botRunGet.bind(mock);
        const origList = mock.botList.bind(mock);
        vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
          if (mode === "errorDetail") {
            throw new Error("detail unavailable");
          }
          const snapshot = await origGet(key);
          if (mode === "slowDetail" || mode === "listError") {
            await gate;
          }
          return snapshot;
        });
        vi.spyOn(mock, "botList").mockImplementation(async (include) => {
          if (mode === "listError") {
            throw new Error("post-stop list unavailable");
          }
          if (mode === "slowList") {
            await gate;
          }
          return origList(include);
        });
        const confirmSpy = vi.spyOn(mock, "botPlanConfirm");

        await act(async () => {
          fireEvent.click(stopButton);
        });
        await waitFor(() =>
          expect(store().lastStopReport?.items[0]?.status).toBe("cancelled"),
        );
        expect((await origGet(id)).status).toBe("cancelled");

        // UI plan confirmation region and button must be immediately blocked/unmounted.
        const plan = screen.queryByRole("region", { name: "待确认执行计划" });
        const sendButton = plan
          ? within(plan).queryByRole("button", { name: /确认并派发/ })
          : null;
        expect(plan).toBeNull();
        expect(
          Boolean(sendButton) && !sendButton?.hasAttribute("disabled"),
        ).toBe(false);
        expect(selectIsRunPlanActionBlocked(store(), id)).toBe(true);

        if (tab === "runs") {
          // Runs tab falls back cleanly to the read-only plan snapshot section.
          expect(screen.getByText("执行计划快照")).toBeTruthy();
        }
        if (mode === "normal") {
          expect(store().runsById[id]?.status).toBe("cancelled");
          expect(
            store().stopConfirmedNonActiveStatusByRunId[id],
          ).toBeUndefined();
        } else {
          // Genuine cached detail is preserved (not artificially mutated to cancelled),
          // while reactive stop-confirmed state blocks plan confirmation.
          expect(store().runsById[id]?.status).toBe("awaitingPlan");
          expect(store().stopConfirmedNonActiveStatusByRunId[id]).toBe(
            "cancelled",
          );
        }

        // Direct store-level confirmPlan must also reject locally with 0 IPC calls.
        await expect(
          store().confirmPlan(id, run.revision, planItemsPayload),
        ).rejects.toMatchObject({
          code: "conflict",
          reasonCode: "invalidStateTransition",
        });
        expect(store().runActionErrorById[id]?.reasonCode).toBe(
          "invalidStateTransition",
        );
        expect(confirmSpy).toHaveBeenCalledTimes(0);

        // Once slow detail/list gates release, genuine detail backfill converges cleanly
        // and removes the run from stopConfirmedNonActiveStatusByRunId.
        if (
          mode === "slowDetail" ||
          mode === "listError" ||
          mode === "slowList"
        ) {
          await act(async () => {
            releaseGate();
          });
          await waitFor(() =>
            expect(store().runsById[id]?.status).toBe("cancelled"),
          );
          expect(
            store().stopConfirmedNonActiveStatusByRunId[id],
          ).toBeUndefined();
        }
      } finally {
        controller.dispose();
        await act(async () => {
          releaseGate();
        });
      }
    },
  );

  test("WP-192 P2-33 isolation: subsequent stopAll overwriting lastStopReport never unblocks earlier cancelled run, and unrelated Bot awaitingPlan remains confirmable", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const makeBot = (name: string) =>
      mock.botSave({
        id: null,
        expectedRevision: null,
        name,
        avatar: "bot",
        purpose: `Isolation check for ${name}`,
        rules: "",
        workspaceId: "ws-braid",
        coordinator: { key: "coordinator", provider: "agy" },
        workers: [{ key: "reviewer", provider: "codex" }],
        limits: {
          maxWorkers: 2,
          maxParallel: 1,
          timeoutMinutes: 15,
          dailySteps: 20,
          dailyTokens: null,
        },
        enabled: true,
        archived: false,
      });

    const botA = await makeBot("Bot A Cancelled");
    const botB = await makeBot("Bot B Unrelated");
    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    const store = useBotsStore.getState;
    store().setApi(mock);

    const runA = await store().startRun(botA.id, "plan", "plan for bot A");
    const itemsA = (runA.plan?.items ?? []).map((item) => ({
      id: item.id,
      title: item.title,
      targetKey: item.targetKey,
      prompt: item.prompt,
    }));

    let releaseRunA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseRunA = resolve;
    });
    let releasedA = false;
    const releaseGateA = () => {
      if (!releasedA) {
        releasedA = true;
        releaseRunA();
      }
    };

    try {
      const origGet = mock.botRunGet.bind(mock);
      const origList = mock.botList.bind(mock);
      const origStopAll = mock.botStopAll.bind(mock);
      let failList = true;

      vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
        const snapshot = await origGet(key);
        if (key === runA.id) {
          await gateA;
        }
        return snapshot;
      });
      vi.spyOn(mock, "botList").mockImplementation(async (include) => {
        if (failList) {
          throw new Error("list unavailable after first stop");
        }
        return origList(include);
      });
      const confirmSpy = vi.spyOn(mock, "botPlanConfirm");

      // Stop #1 confirms runA cancelled while botList fails and botRunGet hangs.
      const report1 = await store().stopAll();
      expect(report1.items[0]?.runId).toBe(runA.id);
      expect(report1.items[0]?.status).toBe("cancelled");
      expect(store().runsById[runA.id]?.status).toBe("awaitingPlan");
      expect(store().stopConfirmedNonActiveStatusByRunId[runA.id]).toBe(
        "cancelled",
      );
      expect(selectIsRunPlanActionBlocked(store(), runA.id)).toBe(true);

      // Start an unrelated awaitingPlan on Bot B.
      const runB = await store().startRun(botB.id, "plan", "plan for bot B");
      const itemsB = (runB.plan?.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        targetKey: item.targetKey,
        prompt: item.prompt,
      }));
      expect(store().runsById[runB.id]?.status).toBe("awaitingPlan");
      expect(selectIsRunPlanActionBlocked(store(), runB.id)).toBe(false);

      // Stop #2 returns an empty report overwriting lastStopReport (without touching runA or runB).
      const stopSpy = vi.spyOn(mock, "botStopAll").mockResolvedValueOnce({
        requestedAt: Date.now(),
        items: [],
        requestedCount: 0,
        unverifiedCount: 0,
      });
      const report2 = await store().stopAll();
      expect(report2.items).toHaveLength(0);
      expect(store().lastStopReport?.items).toHaveLength(0);
      stopSpy.mockImplementation(origStopAll);

      // Overwriting lastStopReport must NOT unblock runA!
      expect(store().stopConfirmedNonActiveStatusByRunId[runA.id]).toBe(
        "cancelled",
      );
      expect(selectIsRunPlanActionBlocked(store(), runA.id)).toBe(true);
      await expect(
        store().confirmPlan(runA.id, runA.revision, itemsA),
      ).rejects.toMatchObject({
        code: "conflict",
        reasonCode: "invalidStateTransition",
      });
      expect(confirmSpy).toHaveBeenCalledTimes(0);

      // Unrelated Bot B's awaitingPlan remains fully confirmable.
      failList = false;
      expect(selectIsRunPlanActionBlocked(store(), runB.id)).toBe(false);
      const confirmedB = await store().confirmPlan(
        runB.id,
        runB.revision,
        itemsB,
      );
      expect(confirmedB.id).toBe(runB.id);
      expect(confirmSpy).toHaveBeenCalledTimes(1);

      // Releasing runA's hung detail converges genuinely to cancelled and clears the guard entry.
      releaseGateA();
      await waitFor(() =>
        expect(store().runsById[runA.id]?.status).toBe("cancelled"),
      );
      expect(
        store().stopConfirmedNonActiveStatusByRunId[runA.id],
      ).toBeUndefined();
    } finally {
      releaseGateA();
    }
  });

  test("WP-192 P2-33 reconciling & standalone BotPlanConfirmCard defense-in-depth: never forces reconciling to cancelled, and disables card button immediately on stop confirmation", async () => {
    const mock = createMockApi({
      bots: {
        seedDefault: false,
        asyncTransitionDelayMs: null,
        emitAsyncTaskEvents: false,
      },
    });
    const workspaces = await mock.workspaceList();
    const providers = await mock.providerList();
    const bot = await mock.botSave({
      id: null,
      expectedRevision: null,
      name: "WP-192 Reconcile & Card Bot",
      avatar: "bot",
      purpose: "Verify reconciling preservation and standalone card guard",
      rules: "",
      workspaceId: "ws-braid",
      coordinator: { key: "coordinator", provider: "agy" },
      workers: [{ key: "reviewer", provider: "codex" }],
      limits: {
        maxWorkers: 2,
        maxParallel: 1,
        timeoutMinutes: 15,
        dailySteps: 20,
        dailyTokens: null,
      },
      enabled: true,
      archived: false,
    });

    useWorkspacesStore.setState({ workspaces });
    useProvidersStore.setState({ providers });
    const store = useBotsStore.getState;
    store().setApi(mock);

    const run = await store().startRun(bot.id, "plan", "reconciling check");
    const id = run.id;

    let releaseReconcile!: () => void;
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    let released = false;
    const releaseAll = () => {
      if (!released) {
        released = true;
        releaseReconcile();
      }
    };

    try {
      // Part A: stopAll returning active `reconciling` must NOT record into
      // stopConfirmedNonActiveStatusByRunId or force runsById[id].status to "cancelled".
      vi.spyOn(mock, "botStopAll").mockResolvedValueOnce({
        requestedAt: Date.now(),
        items: [
          {
            botId: bot.id,
            botName: bot.name,
            runId: id,
            outcome: "unverified",
            status: "reconciling",
            reasonCode: "stopUnverified",
            affectedTaskIds: [],
          },
        ],
        requestedCount: 0,
        unverifiedCount: 1,
      });
      const origList = mock.botList.bind(mock);
      const origGet = mock.botRunGet.bind(mock);
      vi.spyOn(mock, "botList").mockImplementation(async (include) => {
        await reconcileGate;
        return origList(include);
      });
      vi.spyOn(mock, "botRunGet").mockImplementation(async (key) => {
        await reconcileGate;
        return origGet(key);
      });

      await store().stopAll();
      expect(store().stopConfirmedNonActiveStatusByRunId[id]).toBeUndefined();
      expect(store().runsById[id]?.status).toBe("awaitingPlan");
      expect(selectIsRunPlanActionBlocked(store(), id)).toBe(false);

      // Authoritative summary reporting `reconciling` at a newer revision blocks plan confirmation
      // without ever coercing status to "cancelled".
      const currentSummaries = await origList(false);
      const reconcilingSummaries = currentSummaries.map((summary) =>
        summary.id === bot.id && summary.currentRun?.id === id
          ? {
              ...summary,
              currentRun: {
                ...summary.currentRun,
                status: "reconciling" as const,
                revision: run.revision + 1,
                updatedAt: run.updatedAt + 1_000,
              },
            }
          : summary,
      );
      useBotsStore.setState({ summaries: reconcilingSummaries });
      expect(store().runsById[id]?.status).toBe("awaitingPlan");
      expect(selectIsRunPlanActionBlocked(store(), id)).toBe(true);

      // Restore awaitingPlan summaries for Part B standalone BotPlanConfirmCard test.
      useBotsStore.setState({ summaries: currentSummaries });
      expect(selectIsRunPlanActionBlocked(store(), id)).toBe(false);

      // Part B: standalone BotPlanConfirmCard disables button & bails on click immediately
      // when stopConfirmedNonActiveStatusByRunId marks run cancelled even if `run` prop is stale.
      const confirmSpy = vi.spyOn(mock, "botPlanConfirm");
      render(
        <TooltipProvider>
          <BotPlanConfirmCard profile={bot} run={run} providers={providers} />
          <ToastViewport />
        </TooltipProvider>,
      );

      const confirmButton = screen.getByRole("button", { name: /确认并派发/ });
      expect(confirmButton.hasAttribute("disabled")).toBe(false);

      await act(async () => {
        await store().stopAll();
      });

      expect(store().stopConfirmedNonActiveStatusByRunId[id]).toBe("cancelled");
      expect(confirmButton.hasAttribute("disabled")).toBe(true);
      await act(async () => {
        fireEvent.click(confirmButton);
      });
      expect(confirmSpy).toHaveBeenCalledTimes(0);
    } finally {
      releaseAll();
    }
  });
});
