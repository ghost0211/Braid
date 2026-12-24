import type {
  ProviderInfo,
  SshHostConfig,
  Task,
  TaskEventEnvelope,
  TaskEventsTailPage,
  Workspace,
} from "@braid/protocol-ts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { ConversationView } from "./ConversationView";
import {
  SSH_RECONNECT_DEBOUNCE_MS,
  SSH_WAKE_THRESHOLD_MS,
} from "./SshReconnectBar";

const visibilityDescriptor = Object.getOwnPropertyDescriptor(
  Document.prototype,
  "visibilityState",
);

function makeSshHost(id: string, name: string): SshHostConfig {
  return {
    id,
    name,
    host: "10.0.0.2",
    port: 22,
    user: "dev",
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: "/home/dev",
    agyCommand: null,
    codexCommand: null,
    opencodeCommand: null,
    piCommand: null,
    claudeCommand: null,
    enabled: true,
  };
}

function makeProvider(
  id: string,
  status: ProviderInfo["status"],
  statusDetail: string | null = null,
): ProviderInfo {
  return {
    id,
    displayName: id,
    status,
    version: status === "ready" ? "0.180.0" : null,
    executable: status === "ready" ? "codex" : null,
    capabilities: {
      loadSession: true,
      setModel: true,
      setMode: true,
      images: true,
      slashCommands: true,
      plan: true,
      usage: false,
    },
    statusDetail,
  };
}

function makeWorkspace(id: string, sshHostId: string | null = null): Workspace {
  return {
    id,
    name: "测试工作区",
    path: "/home/dev/project",
    sshHostId,
    isGit: false,
    defaultProvider: null,
    pinned: false,
    archived: false,
    createdAt: 1,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-paging",
    workspaceId: "ws-paging",
    title: "超大历史会话分页",
    provider: "agy",
    model: null,
    mode: null,
    effort: null,
    approvalPolicy: "ask",
    status: "idle",
    unread: false,
    cwd: "/home/dev/project",
    worktree: null,
    providerSessionId: "session-1",
    diffStats: { files: 0, additions: 0, deletions: 0 },
    pinned: false,
    archived: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    lastEventSeq: 0,
    ...overrides,
  };
}

function makeNoticeHistory(taskId: string, count: number): TaskEventEnvelope[] {
  return Array.from({ length: count }, (_, index) => ({
    taskId,
    seq: index + 1,
    ts: 1_000 + index,
    turnId: null,
    event: {
      type: "notice" as const,
      level: "info" as const,
      message: `历史消息 ${index + 1}`,
    },
  }));
}

function tailPage(
  events: readonly TaskEventEnvelope[],
  beforeSeq: number | null | undefined,
  limit: number | null | undefined,
): TaskEventsTailPage {
  const max = limit ?? 250;
  if (max <= 0) return { events: [], hasMore: false, earliestSeq: null };
  const eligible =
    beforeSeq == null
      ? [...events]
      : events.filter((event) => event.seq < beforeSeq);
  const start = Math.max(0, eligible.length - max);
  const page = eligible.slice(start);
  return {
    events: page,
    hasMore: start > 0,
    earliestSeq: page[0]?.seq ?? null,
  };
}

function mockTailFrom(events: readonly TaskEventEnvelope[]) {
  return vi
    .spyOn(api, "taskEventsTail")
    .mockImplementation(async (_taskId, beforeSeq, limit) =>
      tailPage(events, beforeSeq, limit),
    );
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (visibilityDescriptor) {
    Reflect.deleteProperty(document, "visibilityState");
    Object.defineProperty(
      Document.prototype,
      "visibilityState",
      visibilityDescriptor,
    );
  }
  useTasksStore.setState({ tasks: [], ready: true });
  useTranscriptStore.setState({ tasks: {} });
  useProvidersStore.setState({ providers: [] });
  useSshHostsStore.setState({ hosts: [] });
  useUiStore.setState({ view: "main", selectedTaskId: null });
});

describe("WP-140 tail paging and SSH reconnect", () => {
  test("opens a 600-event task with only the latest 250 events, prepends earlier pages without losing live events", async () => {
    const taskId = "task-paging-600";
    const workspace = makeWorkspace("ws-paging");
    const task = makeTask({
      id: taskId,
      workspaceId: workspace.id,
      lastEventSeq: 600,
    });
    const events = makeNoticeHistory(taskId, 600);
    let emitLive: ((envelope: TaskEventEnvelope) => void) | undefined;
    const originalOnTaskEvent = api.onTaskEvent.bind(api);
    vi.spyOn(api, "onTaskEvent").mockImplementation((callback) => {
      emitLive = callback;
      return originalOnTaskEvent(callback);
    });
    const tailSpy = mockTailFrom(events);
    const legacySpy = vi.spyOn(api, "taskEvents").mockResolvedValue([]);

    useTasksStore.setState({ tasks: [task], ready: true });
    useWorkspacesStore.setState({ workspaces: [workspace] });
    useUiStore.setState({ view: "main", selectedTaskId: taskId });
    useTranscriptStore.setState({ tasks: {} });

    render(<ConversationView taskId={taskId} />);

    const loadEarlierButton = await screen.findByRole("button", {
      name: "加载更早的历史消息",
    });
    expect(loadEarlierButton).toBeTruthy();
    expect(tailSpy).toHaveBeenCalledWith(taskId, null, 250);
    expect(legacySpy).not.toHaveBeenCalled();

    const initial = useTranscriptStore.getState().tasks[taskId];
    expect(initial?.items).toHaveLength(250);
    expect(initial?.earliestSeq).toBe(351);
    expect(initial?.lastSeq).toBe(600);
    expect(initial?.hasMore).toBe(true);

    // A live event arriving after the tail must not conflict with later prepends.
    expect(emitLive).toBeDefined();
    act(() => {
      emitLive?.({
        taskId,
        seq: 601,
        ts: 2_000,
        turnId: null,
        event: {
          type: "notice",
          level: "info",
          message: "实时消息 601",
        },
      });
    });
    await waitFor(() => {
      expect(useTranscriptStore.getState().tasks[taskId]?.lastSeq).toBe(601);
    });
    const withLive = useTranscriptStore.getState().tasks[taskId];
    expect(withLive?.items).toHaveLength(251);

    fireEvent.click(loadEarlierButton);
    await waitFor(() => {
      const state = useTranscriptStore.getState().tasks[taskId];
      expect(state?.earliestSeq).toBe(101);
      expect(state?.items).toHaveLength(501);
    });
    const appended = useTranscriptStore.getState().tasks[taskId];
    expect(appended?.lastSeq).toBe(601);
    expect(appended?.hasMore).toBe(true);
    const messages = appended?.items.map((item) =>
      item.kind === "notice" ? item.message : item.kind,
    );
    expect(messages?.[0]).toBe("历史消息 101");
    expect(messages?.[249]).toBe("历史消息 350");
    expect(messages?.[250]).toBe("历史消息 351");
    expect(messages?.at(-2)).toBe("历史消息 600");
    expect(messages?.at(-1)).toBe("实时消息 601");
    expect(new Set(appended?.items.map((item) => item.id)).size).toBe(501);

    // Loading the remaining earlier page completes history and hides the bar.
    fireEvent.click(screen.getByRole("button", { name: "加载更早的历史消息" }));
    await waitFor(() => {
      const state = useTranscriptStore.getState().tasks[taskId];
      expect(state?.earliestSeq).toBe(1);
      expect(state?.items).toHaveLength(601);
      expect(state?.hasMore).toBe(false);
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "加载更早的历史消息" }),
      ).toBeNull();
    });
  });

  test("Ctrl+F shows a limited-history hint and loads all earlier pages on click", async () => {
    const taskId = "task-find-600";
    const workspace = makeWorkspace("ws-find");
    const task = makeTask({
      id: taskId,
      workspaceId: workspace.id,
      lastEventSeq: 600,
    });
    const events = makeNoticeHistory(taskId, 600);
    mockTailFrom(events);

    useTasksStore.setState({ tasks: [task], ready: true });
    useWorkspacesStore.setState({ workspaces: [workspace] });
    useUiStore.setState({ view: "main", selectedTaskId: taskId });
    useTranscriptStore.setState({ tasks: {} });

    render(<ConversationView taskId={taskId} />);
    await screen.findByRole("button", { name: "加载更早的历史消息" });

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const hint = await screen.findByTestId("find-history-hint");
    expect(hint.textContent).toContain(
      "当前已加载最近部分历史，点击加载全部历史以搜索更早记录",
    );
    fireEvent.click(screen.getByRole("button", { name: "加载全部历史" }));
    await waitFor(() => {
      const state = useTranscriptStore.getState().tasks[taskId];
      expect(state?.earliestSeq).toBe(1);
      expect(state?.items).toHaveLength(600);
      expect(state?.hasMore).toBe(false);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("find-history-hint")).toBeNull();
    });
  });

  test("renders full timeline day pills and dots from turnSummaries on initial tail fetch and loads earlier turns on click", async () => {
    const taskId = "task-timeline-paged";
    const workspace = makeWorkspace("ws-timeline");
    const day1 = Date.UTC(2026, 11, 21, 10, 0, 0);
    const day2 = Date.UTC(2026, 11, 23, 14, 0, 0);
    const events: TaskEventEnvelope[] = [];
    let seq = 0;
    const addTurn = (turnNum: number, ts: number) => {
      const turnId = `turn-${turnNum}`;
      seq += 1;
      events.push({
        taskId,
        seq,
        ts,
        turnId,
        event: {
          type: "turnStarted",
          turnId,
          content: [{ text: { text: `历史提问 ${turnNum}` } }],
        },
      });
      // Pad with 90 streaming deltas so 250 tail events only cover the last ~2 turns.
      for (let d = 1; d <= 90; d += 1) {
        seq += 1;
        events.push({
          taskId,
          seq,
          ts: ts + d,
          turnId,
          event: {
            type: "messageDelta",
            itemId: `msg-${turnNum}`,
            text: `片段${d} `,
          },
        });
      }
    };
    addTurn(1, day1);
    addTurn(2, day1 + 60_000);
    addTurn(3, day2);
    addTurn(4, day2 + 60_000);
    addTurn(5, day2 + 120_000);

    const turnSummaries = events
      .filter((env) => env.event.type === "turnStarted")
      .map((env) => ({
        seq: env.seq,
        turnId: env.turnId ?? `seq-${env.seq}`,
        ts: env.ts,
        preview:
          env.event.type === "turnStarted" && "text" in env.event.content[0]
            ? env.event.content[0].text.text
            : "",
        hasImage: false,
      }));

    vi.spyOn(api, "taskEventsTail").mockImplementation(
      async (_id, beforeSeq, limit) => {
        const page = tailPage(events, beforeSeq, limit);
        return {
          ...page,
          turnSummaries: beforeSeq == null ? turnSummaries : null,
        };
      },
    );

    const task = makeTask({
      id: taskId,
      workspaceId: workspace.id,
      lastEventSeq: seq,
    });
    useTasksStore.setState({ tasks: [task], ready: true });
    useWorkspacesStore.setState({ workspaces: [workspace] });
    useUiStore.setState({ view: "main", selectedTaskId: taskId });
    useTranscriptStore.setState({ tasks: {} });

    render(<ConversationView taskId={taskId} />);

    // Even though only the last 250 events (~2 turns) are hydrated initially,
    // the rail shows the earlier day pill AND all 3 dots from day 2 immediately.
    const rail = await screen.findByRole("navigation", {
      name: "对话轮次快速跳转",
    });
    const dayPill = rail.querySelector<HTMLButtonElement>(
      'button[data-kind="dayPill"]',
    );
    const day2Dots = rail.querySelectorAll<HTMLButtonElement>(
      'button[data-kind="dot"]',
    );
    expect(dayPill).toBeTruthy();
    expect(day2Dots).toHaveLength(3);
    expect(useTranscriptStore.getState().tasks[taskId]?.hasMore).toBe(true);

    // Clicking the earlier day pill automatically hydrates back to turn 1 in one batch.
    if (!dayPill) throw new Error("expected dayPill");
    fireEvent.click(dayPill);
    await waitFor(() => {
      const state = useTranscriptStore.getState().tasks[taskId];
      expect(state?.earliestSeq).toBe(1);
      expect(state?.hasMore).toBe(false);
    });
  });

  test("never shows the SSH disconnect bar for idle-hibernated local or healthy SSH sessions", async () => {
    const localWs = makeWorkspace("ws-local", null);
    const localTask = makeTask({
      id: "task-local-hibernated",
      workspaceId: localWs.id,
      provider: "agy",
      status: "disconnected",
    });
    const sshWs = makeWorkspace("ws-ssh-idle", "devbox");
    const sshTask = makeTask({
      id: "task-ssh-hibernated",
      workspaceId: sshWs.id,
      provider: "ssh:devbox:codex",
      status: "disconnected",
    });
    const { createTranscriptState } = await import("../../stores/transcript");
    useWorkspacesStore.setState({ workspaces: [localWs, sshWs] });
    useTasksStore.setState({ tasks: [localTask, sshTask], ready: true });
    useSshHostsStore.setState({
      hosts: [makeSshHost("devbox", "Devbox")],
    });
    useProvidersStore.setState({
      providers: [makeProvider("ssh:devbox:codex", "ready")],
    });
    useTranscriptStore.setState({
      tasks: {
        [localTask.id]: {
          ...createTranscriptState(localTask.id),
          ready: true,
        },
        [sshTask.id]: {
          ...createTranscriptState(sshTask.id),
          ready: true,
        },
      },
    });

    // Local hibernated task must never show SSH disconnect bar even with configured SSH hosts.
    useUiStore.setState({ view: "main", selectedTaskId: localTask.id });
    const { rerender } = render(<ConversationView taskId={localTask.id} />);
    expect(screen.queryByTestId("ssh-reconnect-bar")).toBeNull();
    // Even if browser goes offline, a local task never shows SSH disconnect bar.
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(screen.queryByTestId("ssh-reconnect-bar")).toBeNull();
    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    // Healthy SSH task that merely hibernated after 30m idle also must not show the SSH disconnect bar.
    useUiStore.setState({ view: "main", selectedTaskId: sshTask.id });
    rerender(<ConversationView taskId={sshTask.id} />);
    expect(screen.queryByTestId("ssh-reconnect-bar")).toBeNull();
  });

  test("shows the SSH disconnect bar on real SSH error/offline and hides it after manual reconnect succeeds", async () => {
    const taskId = "task-ssh-manual";
    const workspace = makeWorkspace("ws-ssh", "devbox");
    const task = makeTask({
      id: taskId,
      workspaceId: workspace.id,
      provider: "ssh:devbox:codex",
      cwd: "/home/dev/project",
      status: "disconnected",
    });
    const reconnect = vi.spyOn(api, "sshHostReconnect").mockResolvedValue({
      reachable: true,
      os: "Linux",
      remoteHome: "/home/dev",
      gitVersion: null,
      agyVersion: null,
      codexVersion: null,
      opencodeVersion: null,
      piVersion: null,
      claudeVersion: null,
      error: null,
    });
    useTasksStore.setState({ tasks: [task], ready: true });
    useWorkspacesStore.setState({ workspaces: [workspace] });
    useSshHostsStore.setState({
      hosts: [
        makeSshHost("devbox", "Devbox"),
        makeSshHost("offline-other", "Offline Other"),
      ],
    });
    useProvidersStore.setState({
      providers: [
        makeProvider("ssh:devbox:codex", "error", "ssh: connection timed out"),
      ],
    });
    useUiStore.setState({ view: "main", selectedTaskId: taskId });
    useTranscriptStore.setState({
      tasks: {
        [taskId]: {
          ...(await import("../../stores/transcript")).createTranscriptState(
            taskId,
          ),
          ready: true,
        },
      },
    });

    render(<ConversationView taskId={taskId} />);
    const bar = await screen.findByTestId("ssh-reconnect-bar");
    expect(bar.textContent).toContain("SSH 连接已断开");
    expect(screen.getByRole("button", { name: "立即重连" })).toBeTruthy();

    // Manual reconnect probes strictly the active task's host (never blocked by unrelated hosts).
    fireEvent.click(screen.getByRole("button", { name: "立即重连" }));
    await waitFor(() => {
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(reconnect).toHaveBeenCalledWith("devbox");
    });
    await waitFor(() => {
      expect(screen.queryByTestId("ssh-reconnect-bar")).toBeNull();
    });
  });

  test("online and long background wakeups debounce one silent SSH reconnect probe and surface banner if unreachable", async () => {
    vi.useFakeTimers();
    setVisibilityState("visible");
    const taskId = "task-ssh-auto";
    const workspace = makeWorkspace("ws-ssh-auto", "devbox");
    const task = makeTask({
      id: taskId,
      workspaceId: workspace.id,
      provider: "ssh:devbox:codex",
      cwd: "/home/dev/project",
      status: "disconnected",
    });
    const reconnect = vi.spyOn(api, "sshHostReconnect").mockResolvedValue({
      reachable: true,
      os: "Linux",
      remoteHome: "/home/dev",
      gitVersion: null,
      agyVersion: null,
      codexVersion: null,
      opencodeVersion: null,
      piVersion: null,
      claudeVersion: null,
      error: null,
    });
    const { createTranscriptState } = await import("../../stores/transcript");
    useTasksStore.setState({ tasks: [task], ready: true });
    useWorkspacesStore.setState({ workspaces: [workspace] });
    useUiStore.setState({ view: "main", selectedTaskId: taskId });
    useTranscriptStore.setState({
      tasks: { [taskId]: { ...createTranscriptState(taskId), ready: true } },
    });

    render(<ConversationView taskId={taskId} />);
    expect(screen.queryByTestId("ssh-reconnect-bar")).toBeNull();

    // Going offline shows the bar; multiple online events collapse into one debounced silent probe.
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(screen.getByTestId("ssh-reconnect-bar")).toBeTruthy();

    act(() => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SSH_RECONNECT_DEBOUNCE_MS - 1);
    });
    expect(reconnect).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(reconnect).toHaveBeenCalledWith("devbox");
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("ssh-reconnect-bar")).toBeNull();

    reconnect.mockClear();

    // A short visibility absence must not probe.
    act(() => {
      setVisibilityState("hidden");
      fireEvent(document, new Event("visibilitychange"));
      vi.advanceTimersByTime(10_000);
    });
    act(() => {
      setVisibilityState("visible");
      fireEvent(document, new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SSH_RECONNECT_DEBOUNCE_MS + 10);
    });
    expect(reconnect).not.toHaveBeenCalled();

    // A sleep-like hidden period (>= 60s) whose silent probe fails surfaces the reconnect bar.
    reconnect.mockResolvedValueOnce({
      reachable: false,
      os: null,
      remoteHome: null,
      gitVersion: null,
      agyVersion: null,
      codexVersion: null,
      opencodeVersion: null,
      piVersion: null,
      claudeVersion: null,
      error: "Connection timed out",
    });
    act(() => {
      setVisibilityState("hidden");
      fireEvent(document, new Event("visibilitychange"));
      vi.advanceTimersByTime(SSH_WAKE_THRESHOLD_MS + 500);
    });
    act(() => {
      setVisibilityState("visible");
      fireEvent(document, new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SSH_RECONNECT_DEBOUNCE_MS);
    });
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(reconnect).toHaveBeenCalledWith("devbox");
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("ssh-reconnect-bar")).toBeTruthy();
  });
});
