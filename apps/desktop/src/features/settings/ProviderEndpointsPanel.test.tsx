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
import { ProviderEndpointsPanel } from "./ProviderEndpointsPanel";
import { ProvidersSection } from "./ProvidersSection";
import {
  defaultProviderConfig,
  setMockProviderStatus,
  useProviderConfigsStore,
} from "./provider-meta";

describe("Phase 2: Claude Code & Codex third-party endpoints (Keychain + EnvVar)", () => {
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
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test("Claude Code configures DeepSeek via Keychain, tests /models, activates without leaking key to ProviderConfig, and switches back to official", async () => {
    const secretSetSpy = vi.spyOn(api, "providerEndpointSecretSet");
    const configSetSpy = vi.spyOn(api, "providerConfigSet");
    const testSpy = vi.spyOn(api, "providerEndpointTest");

    render(
      <TooltipProvider delayDuration={0}>
        <ProvidersSection />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Select Claude Code in the left agent rail.
    const claudeTab = await screen.findByRole("tab", { name: /Claude Code/ });
    fireEvent.click(claudeTab);

    const card = await screen.findByLabelText("Claude Code 配置卡片");
    const endpointsSection = within(card).getByTestId(
      "provider-endpoints-section",
    );

    // Click "第三方网关" mode switcher -> opens editor pre-filled with DeepSeek preset.
    fireEvent.click(
      within(endpointsSection).getByRole("tab", { name: "第三方网关" }),
    );
    const editor = await within(endpointsSection).findByTestId(
      "provider-endpoint-editor",
    );

    // Enter API key into password field and test connection & fetch /models.
    const keyInput = within(editor).getByLabelText<HTMLInputElement>("API Key");
    fireEvent.change(keyInput, {
      target: { value: "sk-deepseek-demo-secret" },
    });

    fireEvent.click(
      within(editor).getByRole("button", { name: "测试连接并拉取模型" }),
    );
    await waitFor(() => {
      expect(testSpy).toHaveBeenCalledTimes(1);
      expect(editor.textContent).toContain("连接成功");
      expect(editor.textContent).toContain("deepseek-reasoner");
    });

    // Save & Activate -> stores secret via Keychain IPC, persists non-secret profile only!
    fireEvent.click(within(editor).getByRole("button", { name: "保存并启用" }));

    await waitFor(() => {
      expect(secretSetSpy).toHaveBeenCalledWith(
        "claude",
        "ep-deepseek",
        "sk-deepseek-demo-secret",
      );
      expect(configSetSpy).toHaveBeenCalled();
      expect(within(card).queryByTestId("provider-endpoint-editor")).toBeNull();
    });

    // Security invariant: persisted ProviderConfig JSON must NEVER contain the plaintext API key!
    const serializedPayloads = configSetSpy.mock.calls.map((call) =>
      JSON.stringify(call[1]),
    );
    for (const payload of serializedPayloads) {
      expect(payload).not.toContain("sk-deepseek-demo-secret");
    }

    // Card reflects active third-party gateway badge and switches back cleanly to Official mode.
    await waitFor(() => {
      expect(endpointsSection.textContent).toContain("网关 · DeepSeek 官方");
      expect(card.textContent).toContain("第三方网关 · DeepSeek 官方");
    });

    fireEvent.click(
      within(endpointsSection).getByRole("tab", { name: "官方账号" }),
    );
    await waitFor(() => {
      expect(endpointsSection.textContent).toContain("官方账号");
    });
  });

  test("SSH remote providers default to envVar mode and do not expose local OS Keychain storage", async () => {
    render(
      <TooltipProvider delayDuration={0}>
        <ProviderEndpointsPanel
          providerId="ssh:dev-gpu:codex"
          kind="codex"
          isRemote
          config={defaultProviderConfig}
          disabled={false}
        />
        <ToastViewport />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "第三方网关" }));
    const editor = await screen.findByTestId("provider-endpoint-editor");

    expect(
      within(editor).queryByRole("button", { name: /系统密钥链/ }),
    ).toBeNull();
    expect(
      within(editor).getByRole("button", { name: "环境变量引用" }),
    ).toBeTruthy();
    expect(editor.textContent).toContain("远端 SSH 主机默认通过远端环境变量");
  });

  test("typing in draft does not storm Keychain IPC and changing baseUrl origin blocks cross-origin secret reuse (B5 + I8)", async () => {
    const secretStatusSpy = vi.spyOn(api, "providerEndpointSecretStatus");
    const testSpy = vi.spyOn(api, "providerEndpointTest");
    const configSetSpy = vi.spyOn(api, "providerConfigSet");

    render(
      <TooltipProvider delayDuration={0}>
        <ProviderEndpointsPanel
          providerId="claude"
          kind="claude"
          isRemote={false}
          config={{
            ...defaultProviderConfig,
            activeEndpointId: "ep-deepseek",
            endpoints: [
              {
                id: "ep-deepseek",
                name: "DeepSeek",
                baseUrl: "https://api.deepseek.com/anthropic",
                keySource: "keychain",
                envVarName: null,
                wireApi: "responses",
                authHeader: "apiKey",
                defaultModel: "deepseek-chat",
                models: ["deepseek-chat"],
                modelMapping: { sonnet: "deepseek-chat" },
                disableNonessentialTraffic: true,
              },
            ],
          }}
          disabled={false}
        />
        <ToastViewport />
      </TooltipProvider>,
    );

    // Open editor for existing saved endpoint.
    fireEvent.click(screen.getByRole("button", { name: /编辑.*DeepSeek/ }));
    const editor = await screen.findByTestId("provider-endpoint-editor");
    await waitFor(() => {
      expect(secretStatusSpy).toHaveBeenCalled();
    });
    const callsBeforeTyping = secretStatusSpy.mock.calls.length;

    // Rapid typing into name & baseUrl must NOT fire Keychain IPC per keystroke (B5).
    const nameInput =
      within(editor).getByLabelText<HTMLInputElement>("方案名称");
    for (const ch of ["A", "AB", "ABC", "ABCD"]) {
      fireEvent.change(nameInput, { target: { value: ch } });
    }
    expect(secretStatusSpy.mock.calls.length).toBe(callsBeforeTyping);

    // Changing baseUrl to a different origin without entering a new key must block testing with old Keychain secret (B5).
    const urlInput =
      within(editor).getByLabelText<HTMLInputElement>(/Base URL/);
    fireEvent.change(urlInput, {
      target: { value: "https://evil-gateway.example/anthropic" },
    });
    fireEvent.click(
      within(editor).getByRole("button", { name: "测试连接并拉取模型" }),
    );
    expect(testSpy).not.toHaveBeenCalled();

    // URLs containing `?query` or `#hash` are rejected before save (I8).
    fireEvent.change(urlInput, {
      target: { value: "https://api.deepseek.com/anthropic?token=1#frag" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "保存并启用" }));
    expect(configSetSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("provider-endpoint-editor")).toBeTruthy();
  });
});
