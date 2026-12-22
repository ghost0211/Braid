import type { Effort, ModelInfo, ProviderInfo } from "@braid/protocol-ts";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { TooltipProvider } from "../../components/ui";
import { clearModelPrefs } from "../../stores/model-prefs";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { ModelEffortPicker } from "./ModelEffortPicker";
import modelPickerCss from "./model-picker.css?raw";

const OPENCODE_PROVIDER: ProviderInfo = {
  id: "opencode",
  displayName: "OpenCode",
  status: "ready",
  version: "2.5.1",
  executable: "opencode",
  capabilities: {
    loadSession: true,
    setModel: true,
    setMode: true,
    images: true,
    slashCommands: true,
    plan: true,
    usage: false,
  },
  statusDetail: null,
};

const MULTI_VENDOR_MODELS: ModelInfo[] = [
  {
    id: "openai/gpt-5",
    displayName: "OpenAI / GPT-5",
    efforts: ["low", "medium", "high", "xHigh"],
    isDefault: true,
  },
  {
    id: "openai/gpt-5-mini",
    displayName: "OpenAI / GPT-5 Mini",
    efforts: ["low", "medium", "high"],
    isDefault: false,
  },
  {
    id: "openai/o3-pro",
    displayName: "OpenAI / O3 Pro",
    efforts: ["low", "high", "max"],
    isDefault: false,
  },
  {
    id: "anthropic/claude-sonnet-4",
    displayName: "Anthropic / Claude Sonnet 4",
    efforts: ["low", "medium", "high"],
    isDefault: false,
  },
  {
    id: "anthropic/claude-opus-4",
    displayName: "Anthropic / Claude Opus 4",
    efforts: ["low", "medium", "high", "max"],
    isDefault: false,
  },
  {
    id: "google/gemini-2.5-pro",
    displayName: "Google / Gemini 2.5 Pro",
    efforts: ["low", "medium", "high"],
    isDefault: false,
  },
  {
    id: "deepseek/deepseek-r1",
    displayName: "DeepSeek / DeepSeek R1",
    efforts: ["low", "high"],
    isDefault: false,
  },
  {
    id: "local/fast-chat",
    displayName: "Local / Fast Chat",
    efforts: [],
    isDefault: false,
  },
];

const COMPACT_FLAT_MODELS: ModelInfo[] = [
  {
    id: "model-alpha",
    displayName: "Model Alpha",
    efforts: ["low", "medium", "high"],
    isDefault: true,
  },
  {
    id: "model-beta",
    displayName: "Model Beta",
    efforts: ["low", "high"],
    isDefault: false,
  },
  {
    id: "model-gamma",
    displayName: "Model Gamma",
    efforts: [],
    isDefault: false,
  },
];

function StatefulPicker({
  models,
  initialModelId,
  initialEffort = null,
  allowProviderSwitch = false,
}: {
  models: readonly ModelInfo[];
  initialModelId: string;
  initialEffort?: Effort | null;
  allowProviderSwitch?: boolean;
}) {
  const [selectedModelId, setSelectedModelId] = useState(initialModelId);
  const [selectedEffort, setSelectedEffort] = useState<Effort | null>(
    initialEffort,
  );
  return (
    <TooltipProvider>
      <ModelEffortPicker
        providers={[OPENCODE_PROVIDER]}
        provider={OPENCODE_PROVIDER}
        models={models}
        selectedModelId={selectedModelId}
        selectedEffort={selectedEffort}
        allowProviderSwitch={allowProviderSwitch}
        onSelectModel={(model) => setSelectedModelId(model.id)}
        onSelectEffort={(effort) => setSelectedEffort(effort)}
      />
    </TooltipProvider>
  );
}

function openModelListView() {
  const trigger = screen.getByRole("button", { name: "选择模型与思考档位" });
  fireEvent.click(trigger);
  const switchBtn = screen.queryByRole("button", { name: /^切换模型：/ });
  if (switchBtn) {
    fireEvent.click(switchBtn);
  }
  return trigger;
}

function MultiEnvHarness({ providers }: { providers: ProviderInfo[] }) {
  const [activeId, setActiveId] = useState("opencode");
  const [modelId, setModelId] = useState("model-alpha");
  const activeProvider =
    providers.find((p) => p.id === activeId) ?? providers[0];
  return (
    <TooltipProvider>
      <ModelEffortPicker
        providers={providers}
        provider={activeProvider}
        models={COMPACT_FLAT_MODELS}
        selectedModelId={modelId}
        selectedEffort={null}
        allowProviderSwitch
        onSelectProvider={(id) => setActiveId(id)}
        onSelectModel={(model) => setModelId(model.id)}
        onSelectEffort={() => {}}
      />
    </TooltipProvider>
  );
}

describe("ModelEffortPicker upgraded list view & preferences", () => {
  beforeEach(async () => {
    localStorage.clear();
    clearModelPrefs();
    await useSettingsStore.getState().save({ locale: "zh-CN" });
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    clearModelPrefs();
    await useSettingsStore.getState().save({ locale: "zh-CN" });
  });

  test("shows model search when >= 8 models, filters by name/ID/vendor, and hides search when < 8 models", () => {
    const first = render(
      <StatefulPicker
        models={COMPACT_FLAT_MODELS}
        initialModelId="model-alpha"
      />,
    );
    openModelListView();
    expect(screen.queryByRole("textbox", { name: "搜索模型" })).toBeNull();
    first.unmount();

    render(
      <StatefulPicker
        models={MULTI_VENDOR_MODELS}
        initialModelId="openai/gpt-5"
      />,
    );
    openModelListView();

    const searchInput = screen.getByRole<HTMLInputElement>("textbox", {
      name: "搜索模型",
    });
    // Filter by vendor name.
    fireEvent.change(searchInput, { target: { value: "Anthropic" } });
    expect(
      screen.getByRole("button", { name: "Anthropic / Claude Sonnet 4" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Anthropic / Claude Opus 4" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "OpenAI / GPT-5" })).toBeNull();

    // Filter by raw model ID substring.
    fireEvent.change(searchInput, { target: { value: "deepseek-r1" } });
    expect(
      screen.getByRole("button", { name: "DeepSeek / DeepSeek R1" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Anthropic / Claude Sonnet 4" }),
    ).toBeNull();

    // Empty search state + clear button restores all results.
    fireEvent.change(searchInput, { target: { value: "no-such-model-xyz" } });
    expect(screen.getByText("没有匹配的模型")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "清空模型搜索" }));
    expect(searchInput.value).toBe("");
    expect(screen.getByRole("button", { name: "OpenAI / GPT-5" })).toBeTruthy();
  });

  test("groups multi-vendor models by vendor and pins favorites and recent models at top", () => {
    render(
      <StatefulPicker
        models={MULTI_VENDOR_MODELS}
        initialModelId="openai/gpt-5"
      />,
    );
    openModelListView();

    // Vendor headers appear automatically when >= 2 vendors exist.
    expect(screen.getByText("OpenAI")).toBeTruthy();
    expect(screen.getByText("Anthropic")).toBeTruthy();
    expect(screen.getByText("Google")).toBeTruthy();
    expect(screen.getByText("DeepSeek")).toBeTruthy();

    // Star a model -> moves it into "已收藏" group at top without closing the popover.
    fireEvent.click(
      screen.getByRole("button", {
        name: "收藏模型 Anthropic / Claude Opus 4",
      }),
    );
    expect(screen.getByText("已收藏")).toBeTruthy();
    const favUnstarBtn = screen.getByRole("button", {
      name: "取消收藏模型 Anthropic / Claude Opus 4",
    });
    expect(favUnstarBtn.getAttribute("aria-pressed")).toBe("true");

    // Pick Google / Gemini 2.5 Pro -> records recent models (Gemini 2.5 Pro + previous GPT-5).
    fireEvent.click(
      screen.getByRole("button", { name: "Google / Gemini 2.5 Pro" }),
    );
    // Re-open model list from slider view.
    fireEvent.click(
      screen.getByRole("button", {
        name: /切换模型：Google \/ Gemini 2.5 Pro/,
      }),
    );
    expect(screen.getByText("最近使用")).toBeTruthy();

    // Verify order: Favorites header appears before Recent header, and each model button is unique.
    const favHeading = screen.getByText("已收藏");
    const recentHeading = screen.getByText("最近使用");
    expect(
      Boolean(
        favHeading.compareDocumentPosition(recentHeading) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(
      screen.getAllByRole("button", { name: "Anthropic / Claude Opus 4" }),
    ).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: "Google / Gemini 2.5 Pro" }),
    ).toHaveLength(1);
  });

  test("supports one-click switch back to previous model and auto-restores remembered effort per model", async () => {
    render(
      <StatefulPicker
        models={MULTI_VENDOR_MODELS}
        initialModelId="openai/gpt-5"
        initialEffort="high"
      />,
    );
    const trigger = screen.getByRole("button", { name: "选择模型与思考档位" });

    // 1. Explicitly set `xHigh` on OpenAI / GPT-5.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "极高" }));
    expect(trigger.textContent).toContain("极高");

    // 2. Switch to Anthropic / Claude Sonnet 4 and set `low`.
    fireEvent.click(
      screen.getByRole("button", { name: /切换模型：OpenAI \/ GPT-5/ }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Anthropic / Claude Sonnet 4" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "低" }));
    expect(trigger.textContent).toContain("Anthropic / Claude Sonnet 4");
    expect(trigger.textContent).toContain("低");

    // 3. Open model list -> one-click "切换回 OpenAI / GPT-5" appears and restores `极高`!
    fireEvent.click(
      screen.getByRole("button", {
        name: /切换模型：Anthropic \/ Claude Sonnet 4/,
      }),
    );
    const quickBack = screen.getByRole("button", {
      name: "切换回 OpenAI / GPT-5",
    });
    fireEvent.click(quickBack);

    await waitFor(() => {
      expect(trigger.textContent).toContain("OpenAI / GPT-5");
      expect(trigger.textContent).toContain("极高");
    });

    // 4. Switching back to Anthropic / Claude Sonnet 4 restores its remembered `低` effort!
    fireEvent.click(
      screen.getByRole("button", { name: /切换模型：OpenAI \/ GPT-5/ }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "切换回 Anthropic / Claude Sonnet 4",
      }),
    );

    await waitFor(() => {
      expect(trigger.textContent).toContain("Anthropic / Claude Sonnet 4");
      expect(trigger.textContent).toContain("低");
    });
  });

  test("groups Pi-style slash IDs by vendor and ensures every icon button has an accessible name in English", async () => {
    await useSettingsStore.getState().save({ locale: "en" });
    const piModels: ModelInfo[] = [
      {
        id: "agy-router/codex/gpt-6-luna",
        displayName: "GPT-6 Luna · agy-router",
        efforts: ["low", "medium", "high", "xHigh", "max"],
        isDefault: true,
      },
      {
        id: "anthropic/claude-sonnet-4",
        displayName: "Claude Sonnet 4 · anthropic",
        efforts: ["low", "medium", "high"],
        isDefault: false,
      },
    ];

    render(
      <StatefulPicker
        models={piModels}
        initialModelId="agy-router/codex/gpt-6-luna"
      />,
    );
    const trigger = screen.getByRole("button", {
      name: "Select model and reasoning effort",
    });
    fireEvent.click(trigger);
    fireEvent.click(
      screen.getByRole("button", {
        name: /Switch model: GPT-6 Luna · agy-router/,
      }),
    );

    expect(screen.getByText("agy-router")).toBeTruthy();
    expect(screen.getByText("anthropic")).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Favorite model GPT-6 Luna · agy-router",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "GPT-6 Luna · agy-router" }),
    ).toBeTruthy();
  });

  test("switches across local and multiple SSH host environment tabs cleanly without stacking", () => {
    useSshHostsStore.setState({
      hosts: [
        {
          id: "ubuntu-dev",
          name: "ubuntu-dev",
          host: "10.0.0.10",
          port: 22,
          user: "dev",
          identityFile: null,
          extraSshArgs: [],
          defaultRemoteRoot: "/home/dev",
          agyCommand: null,
          codexCommand: null,
          enabled: true,
        },
        {
          id: "gpu-box",
          name: "GPU 算力机",
          host: "10.0.0.20",
          port: 22,
          user: "gpu",
          identityFile: null,
          extraSshArgs: [],
          defaultRemoteRoot: "/home/gpu",
          agyCommand: null,
          codexCommand: null,
          enabled: true,
        },
      ],
    });

    const multiEnvProviders: ProviderInfo[] = [
      OPENCODE_PROVIDER,
      {
        ...OPENCODE_PROVIDER,
        id: "ssh:ubuntu-dev:agy",
        displayName: "Antigravity · ubuntu-dev",
      },
      {
        ...OPENCODE_PROVIDER,
        id: "ssh:ubuntu-dev:codex",
        displayName: "Codex · ubuntu-dev",
      },
      {
        ...OPENCODE_PROVIDER,
        id: "ssh:gpu-box:claude",
        displayName: "Claude Code · GPU 算力机",
      },
    ];

    render(<MultiEnvHarness providers={multiEnvProviders} />);
    openModelListView();

    const tablist = screen.getByRole("tablist", {
      name: "按运行环境切换 Provider",
    });
    expect(tablist).toBeTruthy();

    const localTab = screen.getByRole("tab", { name: "本机" });
    const ubuntuTab = screen.getByRole("tab", { name: "ubuntu-dev" });
    const gpuTab = screen.getByRole("tab", { name: "GPU 算力机" });

    // Defaults to the currently active provider's environment tab ("本机").
    expect(localTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "OpenCode" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Antigravity · ubuntu-dev" }),
    ).toBeNull();

    // Switch to ubuntu-dev tab -> shows only ubuntu-dev providers with compact labels.
    fireEvent.click(ubuntuTab);
    expect(ubuntuTab.getAttribute("aria-selected")).toBe("true");
    const agyBtn = screen.getByRole("button", {
      name: "Antigravity · ubuntu-dev",
    });
    expect(agyBtn.textContent).toContain("Antigravity");
    expect(agyBtn.textContent).not.toContain("ubuntu-dev");
    expect(
      screen.queryByRole("button", { name: "Claude Code · GPU 算力机" }),
    ).toBeNull();

    // Switch to GPU 算力机 tab and select its Claude provider.
    fireEvent.click(gpuTab);
    expect(gpuTab.getAttribute("aria-selected")).toBe("true");
    const gpuClaude = screen.getByRole("button", {
      name: "Claude Code · GPU 算力机",
    });
    fireEvent.click(gpuClaude);
    expect(gpuClaude.getAttribute("aria-pressed")).toBe("true");

    useSshHostsStore.setState({ hosts: [] });
  });

  test("model-picker.css uses only design tokens without hardcoded colors", () => {
    expect(modelPickerCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(modelPickerCss).not.toMatch(/\brgba?\s*\(/i);
    expect(modelPickerCss).not.toMatch(/\bhsla?\s*\(/i);
  });
});
