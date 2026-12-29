import type { ProviderInfo, Workspace } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { bindAppearance, useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import * as attachments from "../composer/attachments";
import {
  normalizeDroppedPath,
  OnboardingView,
  shouldShowOnboarding,
} from "./index";

const sampleWorkspace: Workspace = {
  id: "ws-1",
  name: "Braid",
  path: "D:\\proj\\Braid",
  isGit: true,
  defaultProvider: "agy",
  pinned: false,
  archived: false,
  createdAt: 1,
};

const readyProvider: ProviderInfo = {
  id: "agy",
  displayName: "Antigravity (agy)",
  status: "ready",
  version: "1.5.24",
  executable: "C:\\bin\\agy.exe",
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

const notLoggedInProvider: ProviderInfo = {
  ...readyProvider,
  id: "claude",
  displayName: "Claude Code",
  status: "notLoggedIn",
  statusDetail: "请在终端运行 `claude auth login`",
};

let unbindAppearance: (() => void) | undefined;

beforeEach(async () => {
  localStorage.clear();
  await useProvidersStore.getState().load();
  await useWorkspacesStore.getState().load();
  await useSettingsStore.getState().save({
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
    onboarded: false,
  });
  useUiStore.setState({ view: "onboarding", selectedTaskId: null });
  unbindAppearance = bindAppearance();
});

afterEach(() => {
  unbindAppearance?.();
  unbindAppearance = undefined;
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

test("shouldShowOnboarding covers first run, missing workspace, no ready provider, and completed state", () => {
  expect(
    shouldShowOnboarding({
      settings: { onboarded: false },
      workspaces: [sampleWorkspace],
      providers: [readyProvider],
    }),
  ).toBe(true);

  // WP-36: Empty workspace list does not force onboarding once onboarded.
  expect(
    shouldShowOnboarding({
      settings: { onboarded: true },
      workspaces: [],
      providers: [readyProvider],
    }),
  ).toBe(false);

  expect(
    shouldShowOnboarding({
      settings: { onboarded: true },
      workspaces: [sampleWorkspace],
      providers: [notLoggedInProvider],
    }),
  ).toBe(true);

  expect(
    shouldShowOnboarding({
      settings: { onboarded: true },
      workspaces: [sampleWorkspace],
      providers: [readyProvider, notLoggedInProvider],
    }),
  ).toBe(false);

  // Without explicit input, reads directly from stores.
  expect(shouldShowOnboarding()).toBe(true);
});

test("normalizeDroppedPath handles Windows file URIs with spaces and Chinese characters", () => {
  expect(
    normalizeDroppedPath(
      "file:///D:/%E5%B7%A5%E4%BD%9C%E7%A9%BA%E9%97%B4/Braid%20%E9%A1%B9%E7%9B%AE",
    ),
  ).toBe("D:\\工作空间\\Braid 项目");
  expect(normalizeDroppedPath("file:///Users/dev/my%20repo")).toBe(
    "/Users/dev/my repo",
  );
  expect(normalizeDroppedPath("D:\\工作空间\\erow-api 服务端")).toBe(
    "D:\\工作空间\\erow-api 服务端",
  );
  expect(normalizeDroppedPath("   \n")).toBeNull();
});

test("skips workspace setup and persists onboarding for a free chat", async () => {
  vi.spyOn(api, "workspaceList").mockResolvedValue([]);
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
  render(
    <TooltipProvider>
      <OnboardingView />
      <ToastViewport />
    </TooltipProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "下一步" }).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "跳过，先自由对话" }));
  fireEvent.click(screen.getByRole("button", { name: "完成并开始使用" }));
  await waitFor(() => expect(useUiStore.getState().view).toBe("newTask"));
  expect(useUiStore.getState().newTaskWorkspaceId).toBeNull();
  expect((await api.settingsGet()).onboarded).toBe(true);
});

test("completes three-step onboarding in mock mode and does not reappear after reload", async () => {
  const probeSpy = vi.spyOn(api, "providerProbe");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  expect(shouldShowOnboarding()).toBe(true);

  render(
    <TooltipProvider>
      <OnboardingView />
      <ToastViewport />
    </TooltipProvider>,
  );

  // Step 1: probes providers on mount and displays live statuses + login command copy.
  await waitFor(() => expect(probeSpy).toHaveBeenCalledWith("agy"));
  expect(screen.getByText("第 1 步：检测本地 Provider")).toBeTruthy();
  expect(screen.getByText("Claude Code")).toBeTruthy();
  expect(await screen.findByText("claude auth login")).toBeTruthy();

  const claudeRow = document.querySelector<HTMLElement>(
    '[data-provider-id="claude"]',
  );
  expect(claudeRow).not.toBeNull();
  fireEvent.click(
    within(claudeRow as HTMLElement).getByRole("button", {
      name: "复制登录命令",
    }),
  );
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("claude auth login"),
  );

  fireEvent.click(screen.getByRole("button", { name: "下一步" }));

  // Step 2: add workspace with Windows path containing Chinese characters & spaces.
  expect(screen.getByText("第 2 步：添加工作区")).toBeTruthy();
  const newPath = "D:\\工作空间\\Braid 演示项目";
  fireEvent.change(screen.getByLabelText("工作区文件夹路径"), {
    target: { value: newPath },
  });
  fireEvent.click(screen.getByRole("button", { name: "添加工作区" }));

  await waitFor(() =>
    expect(
      useWorkspacesStore
        .getState()
        .workspaces.some((ws) => ws.path === newPath),
    ).toBe(true),
  );
  expect(screen.getByText("Braid 演示项目")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "下一步" }));

  // Step 3: pick default provider & theme (notLoggedIn provider is disabled).
  expect(screen.getByText("第 3 步：默认 Provider 与外观")).toBeTruthy();
  const claudeRadio = screen.getByRole("radio", { name: /Claude Code/ });
  expect((claudeRadio as HTMLInputElement).disabled).toBe(true);

  fireEvent.click(screen.getByRole("radio", { name: /Codex/ }));
  fireEvent.click(screen.getByRole("radio", { name: /浅色/ }));
  await waitFor(() =>
    expect(document.documentElement.dataset.theme).toBe("light"),
  );

  fireEvent.click(screen.getByRole("button", { name: "完成并开始使用" }));

  await waitFor(() => {
    expect(useSettingsStore.getState().settings.onboarded).toBe(true);
    expect(useSettingsStore.getState().settings.defaultProvider).toBe("codex");
    expect(useUiStore.getState().view).toBe("newTask");
  });

  // Simulate refresh by reloading settings from IPC and re-checking shouldShowOnboarding().
  await useSettingsStore.getState().load();
  expect(useSettingsStore.getState().settings.onboarded).toBe(true);
  expect(shouldShowOnboarding()).toBe(false);
});

test("supports drag-and-drop workspace registration and requires at least one workspace in step 2", async () => {
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
  vi.spyOn(api, "workspaceList").mockResolvedValue([]);

  render(
    <TooltipProvider>
      <OnboardingView />
      <ToastViewport />
    </TooltipProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  expect(screen.getByText("第 2 步：添加工作区")).toBeTruthy();

  const nextButton = screen.getByRole("button", { name: "下一步" });
  expect((nextButton as HTMLButtonElement).disabled).toBe(true);

  const dropzone = screen
    .getByText("将项目文件夹拖放到此处，或选择本地目录")
    .closest(".onboarding-dropzone");
  expect(dropzone).toBeTruthy();

  fireEvent.drop(dropzone as HTMLElement, {
    dataTransfer: {
      files: [],
      getData: (type: string) =>
        type === "text/uri-list"
          ? "file:///D:/%E5%B7%A5%E4%BD%9C%E7%A9%BA%E9%97%B4/drop%20project"
          : "",
    },
  });

  await waitFor(() =>
    expect(
      useWorkspacesStore
        .getState()
        .workspaces.some((ws) => ws.path === "D:\\工作空间\\drop project"),
    ).toBe(true),
  );
  expect((nextButton as HTMLButtonElement).disabled).toBe(false);
});

test("registers a native directory drop on the second step", async () => {
  const unlisten = vi.fn();
  const listen = vi
    .spyOn(attachments, "listenForNativeDrop")
    .mockReturnValue(unlisten);
  render(
    <TooltipProvider>
      <OnboardingView />
    </TooltipProvider>,
  );
  expect(listen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
  const [targets, handleDrop] = listen.mock.lastCall ?? [];
  expect(targets?.()[0]?.classList.contains("onboarding-dropzone")).toBe(true);
  const path = String.raw`D:\工作区\中文 项目`;
  handleDrop?.([path]);
  await waitFor(() =>
    expect(
      useWorkspacesStore.getState().workspaces.some((ws) => ws.path === path),
    ).toBe(true),
  );
});
