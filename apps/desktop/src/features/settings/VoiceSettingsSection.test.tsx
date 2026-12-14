import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ToastViewport, TooltipProvider } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { VoiceSettingsSection } from "./VoiceSettingsSection";

beforeEach(async () => {
  localStorage.clear();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  await useSettingsStore.getState().save({ locale: "zh-CN" });
  await api.voiceConfigSet({
    enabled: true,
    engine: "openaiApi",
    apiBaseUrl: "https://api.openai.com/v1",
    apiModel: "whisper-1",
    apiKeyEnv: "OPENAI_API_KEY",
    language: null,
    whisperCliPath: null,
    whisperModelPath: null,
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function renderVoiceSettings() {
  return render(
    <TooltipProvider>
      <VoiceSettingsSection />
      <ToastViewport />
    </TooltipProvider>,
  );
}

test("switches between OpenAI-compatible API and offline whisper-cli forms and persists changes", async () => {
  renderVoiceSettings();

  const toggle = await screen.findByRole("switch", { name: "启用语音输入" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");

  // Default openaiApi form shows API Base URL, Model name, Env var, and env badge.
  const urlInput = screen.getByLabelText<HTMLInputElement>("API Base URL");
  expect(urlInput.value).toBe("https://api.openai.com/v1");
  expect(await screen.findByText("环境变量已配置")).toBeTruthy();

  // Clicking Groq preset updates fields and persists immediately.
  fireEvent.click(screen.getByRole("button", { name: "Groq" }));
  await waitFor(async () => {
    const saved = await api.voiceConfigGet();
    expect(saved.apiBaseUrl).toBe("https://api.groq.com/openai/v1");
    expect(saved.apiModel).toBe("whisper-large-v3-turbo");
    expect(saved.apiKeyEnv).toBe("GROQ_API_KEY");
  });

  // Clicking Local server preset clears apiKeyEnv and shows no-auth badge.
  fireEvent.click(screen.getByRole("button", { name: "本机服务" }));
  await waitFor(() => {
    expect(screen.getByText("无鉴权模式")).toBeTruthy();
  });

  // Switch recognition language via Radix Select.
  const langTrigger = screen.getByRole("combobox", { name: "识别语言" });
  fireEvent.keyDown(langTrigger, { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: "中文 (zh)" }));
  await waitFor(async () => {
    expect((await api.voiceConfigGet()).language).toBe("zh");
  });

  // Switch engine to local offline whisper-cli.
  fireEvent.click(screen.getByRole("radio", { name: /本机离线 whisper-cli/ }));
  const modelInput = await screen.findByLabelText<HTMLInputElement>(
    "GGML 模型文件路径 (.bin)",
  );
  expect(screen.queryByLabelText("API Base URL")).toBeNull();
  expect(await screen.findByText("未找到模型文件")).toBeTruthy();

  // Fill model path and save via explicit button.
  fireEvent.change(modelInput, {
    target: { value: String.raw`D:\models\ggml-base.bin` },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
  await waitFor(async () => {
    const saved = await api.voiceConfigGet();
    expect(saved.engine).toBe("whisperCli");
    expect(saved.whisperModelPath).toBe(String.raw`D:\models\ggml-base.bin`);
  });
  expect(await screen.findByText("模型文件就绪")).toBeTruthy();

  // Toggle voice input master switch off and confirm persistence.
  fireEvent.click(toggle);
  await waitFor(async () => {
    expect((await api.voiceConfigGet()).enabled).toBe(false);
  });
});

test("displays readiness probe feedback and validation errors cleanly", async () => {
  const probeSpy = vi.spyOn(api, "voiceProbe").mockResolvedValueOnce({
    ready: false,
    engine: "openaiApi",
    summary: "Environment variable OPENAI_API_KEY is not set",
    resolvedExecutable: null,
    apiKeyEnvSet: false,
    modelExists: false,
    detail: "Set OPENAI_API_KEY in your system environment.",
  });

  renderVoiceSettings();
  expect(await screen.findByText("未检测到环境变量")).toBeTruthy();
  expect(screen.getByText(/未就绪/)).toBeTruthy();

  probeSpy.mockResolvedValueOnce({
    ready: true,
    engine: "openaiApi",
    summary: "Ready (whisper-1)",
    resolvedExecutable: null,
    apiKeyEnvSet: true,
    modelExists: false,
    detail: "https://api.openai.com/v1/audio/transcriptions",
  });

  fireEvent.click(screen.getByRole("button", { name: "检测就绪" }));
  expect(await screen.findByText("环境变量已配置")).toBeTruthy();
  expect(screen.getByText(/已就绪/)).toBeTruthy();

  // Reject invalid protocol URL on save with clear feedback.
  const urlInput = screen.getByLabelText<HTMLInputElement>("API Base URL");
  fireEvent.change(urlInput, {
    target: { value: "ftp://invalid.example.com" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
  expect(
    (await screen.findAllByText(/保存语音配置失败/)).length,
  ).toBeGreaterThan(0);
});
