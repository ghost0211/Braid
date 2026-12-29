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
import { useProviderAuthStore } from "../../stores/provider-auth";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import {
  mergeAuthSlashCommands,
  parseAuthSlashCommand,
  supportsBuiltinAuthCommand,
} from "../composer/auth-commands";
import { ProviderAuthDialog } from "./ProviderAuthDialog";
import { ProvidersSection } from "./ProvidersSection";
import {
  setMockProviderStatus,
  useProviderConfigsStore,
} from "./provider-meta";

describe("Phase 1: Built-in agent /login, /logout, and auth provenance", () => {
  beforeEach(async () => {
    localStorage.clear();
    useProviderConfigsStore.getState().resetAll();
    useProviderAuthStore.setState({ request: null, authInfoByProvider: {} });
    useProvidersStore.getState().clearModelsCache();
    useProvidersStore.setState({
      providers: [],
      usage: {},
      modelsByProvider: {},
      loadingModels: {},
      modelsFailed: {},
      updatesByProvider: {},
      checkingUpdates: {},
      updatingProviders: {},
    });
    useSshHostsStore.setState({ hosts: [] });
    await act(async () => {
      await useSettingsStore.getState().setLocale("zh-CN");
      await useProvidersStore.getState().load();
      setMockProviderStatus("codex", "ready");
      setMockProviderStatus("claude", "notLoggedIn");
      setMockProviderStatus("pi", "ready");
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test("parseAuthSlashCommand and mergeAuthSlashCommands handle local, remote, Pi, and custom ACP cleanly", () => {
    expect(parseAuthSlashCommand("/login")).toEqual({
      action: "login",
      target: null,
    });
    expect(parseAuthSlashCommand("  /logout anthropic  ")).toEqual({
      action: "logout",
      target: "anthropic",
    });
    expect(parseAuthSlashCommand("/login bug in auth handler")).toBeNull();
    expect(parseAuthSlashCommand("/login\nmore lines")).toBeNull();

    expect(supportsBuiltinAuthCommand("codex")).toEqual({
      login: true,
      logout: true,
      requiresTarget: false,
    });
    expect(supportsBuiltinAuthCommand("pi")).toEqual({
      login: true,
      logout: true,
      requiresTarget: true,
    });
    expect(supportsBuiltinAuthCommand("kimi")).toEqual({
      login: true,
      logout: false,
      requiresTarget: false,
    });
    expect(supportsBuiltinAuthCommand("acp:custom")).toEqual({
      login: false,
      logout: false,
      requiresTarget: false,
    });

    const merged = mergeAuthSlashCommands("codex", [
      { name: "compact", description: "Compact context", inputHint: null },
    ]);
    expect(merged.map((c) => c.name)).toEqual(["compact", "login", "logout"]);

    const customMerged = mergeAuthSlashCommands("acp:custom", [
      { name: "compact", description: "Compact context", inputHint: null },
    ]);
    expect(customMerged.map((c) => c.name)).toEqual(["compact"]);
  });

  test("Settings Providers card displays authSource badge, runs Codex native OAuth/DeviceCode login and logout", async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <ProvidersSection />
        <ProviderAuthDialog />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Select Codex in agent rail
    const codexTab = await screen.findByRole("tab", { name: /Codex/ });
    fireEvent.click(codexTab);

    const card = await screen.findByLabelText("Codex 配置卡片");
    // Auth provenance chip appears when Codex is ready
    await waitFor(() => {
      expect(card.textContent).toContain("ChatGPT · Plus");
    });

    // Click Logout -> confirm logout -> provider flips to notLoggedIn
    fireEvent.click(
      within(card).getByRole("button", { name: "退出登录 Codex" }),
    );
    const logoutDialog = await screen.findByTestId("provider-auth-dialog");
    expect(logoutDialog.textContent).toContain("codex logout");

    fireEvent.click(
      within(logoutDialog).getByRole("button", { name: "确认退出登录" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("provider-auth-dialog")).toBeNull();
      expect(card.getAttribute("data-status")).toBe("notLoggedIn");
    });

    // Click Sign In -> Codex native OAuth starts, switch to DeviceCode, wait for completion -> Ready
    fireEvent.click(within(card).getByRole("button", { name: "登录 Codex" }));
    const loginDialog = await screen.findByTestId("provider-auth-dialog");
    expect(
      await within(loginDialog).findByTestId("provider-auth-oauth"),
    ).toBeTruthy();

    fireEvent.click(
      within(loginDialog).getByRole("tab", { name: "设备码登录" }),
    );
    const deviceBox = await within(loginDialog).findByTestId(
      "provider-auth-device-code",
    );
    expect(deviceBox.textContent).toContain("BRAID-2026");

    await waitFor(
      () => {
        expect(loginDialog.textContent).toContain("登录已完成");
        expect(card.getAttribute("data-status")).toBe("ready");
      },
      { timeout: 3000 },
    );

    fireEvent.click(within(loginDialog).getByRole("button", { name: "完成" }));
    await waitFor(() => {
      expect(screen.queryByTestId("provider-auth-dialog")).toBeNull();
    });
  });

  test("Claude PTY login streams output & refreshes ready state, and Pi prompts for target provider", async () => {
    const startSpy = vi.spyOn(api, "providerAuthLoginStart");

    render(
      <TooltipProvider delayDuration={0}>
        <ProviderAuthDialog />
        <ToastViewport />
      </TooltipProvider>,
    );

    // 1. Open login for Claude Code (starts in notLoggedIn in mock seed)
    act(() => {
      useProviderAuthStore.getState().openLogin("claude");
    });

    const claudeDialog = await screen.findByTestId("provider-auth-dialog");
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        "claude",
        expect.objectContaining({ method: "terminal" }),
        expect.any(Function),
      );
    });
    await waitFor(
      () => {
        expect(claudeDialog.textContent).toContain("登录已完成");
      },
      { timeout: 3000 },
    );
    expect(
      useProvidersStore.getState().providers.find((p) => p.id === "claude")
        ?.status,
    ).toBe("ready");

    fireEvent.click(within(claudeDialog).getByRole("button", { name: "完成" }));
    await waitFor(() => {
      expect(screen.queryByTestId("provider-auth-dialog")).toBeNull();
    });

    // 2. Open login for Pi -> requires selecting target provider before starting
    startSpy.mockClear();
    act(() => {
      useProviderAuthStore.getState().openLogin("pi");
    });
    const piDialog = await screen.findByTestId("provider-auth-dialog");
    await waitFor(() => {
      expect(
        within(piDialog).getByRole("button", { name: "deepseek" }),
      ).toBeTruthy();
    });
    expect(startSpy).not.toHaveBeenCalled();

    fireEvent.click(within(piDialog).getByRole("button", { name: "deepseek" }));
    fireEvent.click(within(piDialog).getByRole("button", { name: "开始登录" }));

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        "pi",
        expect.objectContaining({ target: "deepseek" }),
        expect.any(Function),
      );
    });
  });

  test("handles fast-exit event before start resolves and cancels active session on unmount (I2)", async () => {
    let resolveStart:
      | ((val: {
          kind: "pty";
          sessionId: string;
          terminalId: string;
          commandDisplay: string;
        }) => void)
      | null = null;
    vi.spyOn(api, "providerAuthLoginStart").mockImplementation(
      (_providerId, _options, onEvent) =>
        new Promise((resolve) => {
          // Deliver terminal completed event BEFORE the IPC invoke resolves (race condition).
          onEvent({
            type: "completed",
            success: true,
            provider: null,
            authSource: null,
            error: null,
          });
          resolveStart = resolve;
        }),
    );
    const cancelSpy = vi
      .spyOn(api, "providerAuthLoginCancel")
      .mockResolvedValue(undefined);

    const { unmount } = render(
      <TooltipProvider delayDuration={0}>
        <ProviderAuthDialog />
        <ToastViewport />
      </TooltipProvider>,
    );

    act(() => {
      useProviderAuthStore.getState().openLogin("claude");
    });
    const dialog = await screen.findByTestId("provider-auth-dialog");

    await act(async () => {
      resolveStart?.({
        kind: "pty",
        sessionId: "fast-exit-1",
        terminalId: "term-fast-1",
        commandDisplay: "claude auth login",
      });
    });

    // Must settle into completed state instead of reverting to stuck "active" phase.
    await waitFor(() => {
      expect(dialog.textContent).toContain("登录已完成");
    });

    // Now start a second session that stays active and verify unmount cancels it cleanly.
    vi.spyOn(api, "providerAuthLoginStart").mockResolvedValue({
      kind: "pty",
      sessionId: "active-unmount-2",
      terminalId: "term-active-2",
      commandDisplay: "opencode auth login",
    });
    act(() => {
      useProviderAuthStore.getState().openLogin("opencode");
    });
    await waitFor(() => {
      expect(api.providerAuthLoginStart).toHaveBeenCalledWith(
        "opencode",
        expect.any(Object),
        expect.any(Function),
      );
    });

    unmount();
    expect(cancelSpy).toHaveBeenCalledWith("active-unmount-2");
  });
});
