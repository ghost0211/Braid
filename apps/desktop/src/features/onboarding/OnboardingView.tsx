import type {
  Density,
  ProviderInfo,
  ProviderStatus,
  Theme,
} from "@braid/protocol-ts";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  Monitor,
  Moon,
  RefreshCw,
  Sun,
  Trash2,
  Upload,
  XCircle,
} from "lucide-react";
import {
  type DragEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Chip,
  IconButton,
  Input,
  ProviderDot,
  toast,
} from "../../components/ui";
import { isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useWorkspacesStore } from "../../stores/workspaces";
import { listenForNativeDrop } from "../composer/attachments";
import {
  copyTextToClipboard,
  getProviderLoginCommand,
  getProviderStatusHint,
  providerStatusLabels,
  setMockProviderStatus,
} from "../settings/provider-meta";
import "./onboarding.css";

type Step = 1 | 2 | 3;

const stepItems: readonly { id: Step; title: string; subtitle: string }[] = [
  { id: 1, title: "检测 Provider", subtitle: "检查本地 CLI 与登录态" },
  { id: 2, title: "添加工作区", subtitle: "选择或拖入项目文件夹" },
  { id: 3, title: "默认偏好", subtitle: "选择默认 Agent 与外观" },
];

const providerOrder: Record<string, number> = {
  agy: 0,
  codex: 1,
  opencode: 2,
  pi: 3,
  claude: 4,
  mock: 5,
};

const themeChoices: readonly {
  value: Theme;
  label: string;
  icon: typeof Moon;
}[] = [
  { value: "dark", label: "深色", icon: Moon },
  { value: "light", label: "浅色", icon: Sun },
  { value: "system", label: "跟随系统", icon: Monitor },
];

const densityChoices: readonly {
  value: Density;
  label: string;
  hint: string;
}[] = [
  { value: "compact", label: "紧凑", hint: "32px 行高" },
  { value: "comfortable", label: "舒适", hint: "40px 行高" },
];

const mockStatusOptions: readonly {
  status: Exclude<ProviderStatus, "checking">;
  label: string;
}[] = [
  { status: "ready", label: "可用" },
  { status: "notLoggedIn", label: "未登录" },
  { status: "notInstalled", label: "未安装" },
];

/** Normalizes a dropped file URI or plain path into a local OS directory path. */
export function normalizeDroppedPath(raw: string): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));
  if (!firstLine) return null;
  if (!firstLine.toLowerCase().startsWith("file://")) {
    return firstLine;
  }
  try {
    const url = new URL(firstLine);
    let pathname = decodeURIComponent(url.pathname);
    if (/^\/[a-zA-Z]:\//.test(pathname)) {
      pathname = pathname.slice(1).replace(/\//g, "\\");
    }
    return pathname || null;
  } catch {
    return null;
  }
}

function sortProviders(list: readonly ProviderInfo[]): ProviderInfo[] {
  return [...list].sort(
    (a, b) =>
      (providerOrder[a.id] ?? 99) - (providerOrder[b.id] ?? 99) ||
      a.id.localeCompare(b.id),
  );
}

function StepStatusBadge({ status }: { status: ProviderStatus }) {
  const Icon =
    status === "ready"
      ? CheckCircle2
      : status === "notLoggedIn"
        ? AlertTriangle
        : status === "notInstalled"
          ? XCircle
          : status === "checking"
            ? Loader2
            : AlertCircle;

  return (
    <span className="onboarding-status-badge" data-status={status}>
      <Icon
        size={13}
        aria-hidden="true"
        className={status === "checking" ? "onboarding-spin" : undefined}
      />
      <span>{providerStatusLabels[status]}</span>
    </span>
  );
}

/** Three-step first-run onboarding wizard: probe providers, add workspace, pick defaults. */
export function OnboardingView() {
  const [step, setStep] = useState<Step>(1);
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});
  const [probingAll, setProbingAll] = useState(false);

  const [pathInput, setPathInput] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);
  const [addingWorkspace, setAddingWorkspace] = useState(false);
  const [dragging, setDragging] = useState(false);
  const pathInputRef = useRef<HTMLInputElement>(null);

  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);

  const providers = useProvidersStore((state) => state.providers);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const settings = useSettingsStore((state) => state.settings);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const setDensity = useSettingsStore((state) => state.setDensity);
  const saveSettings = useSettingsStore((state) => state.save);
  const openNewTask = useUiStore((state) => state.openNewTask);

  const sortedProviders = useMemo(() => sortProviders(providers), [providers]);
  const readyProviders = useMemo(
    () => sortedProviders.filter((provider) => provider.status === "ready"),
    [sortedProviders],
  );

  const runProbeOne = useCallback(async (providerId: string) => {
    setProbingIds((prev) => ({ ...prev, [providerId]: true }));
    try {
      await useProvidersStore.getState().probe(providerId);
    } catch (error) {
      reportError(error);
    } finally {
      setProbingIds((prev) => ({ ...prev, [providerId]: false }));
    }
  }, []);

  const runProbeAll = useCallback(async () => {
    setProbingAll(true);
    try {
      let current = useProvidersStore.getState().providers;
      if (current.length === 0) {
        await useProvidersStore.getState().load();
        current = useProvidersStore.getState().providers;
      }
      await Promise.all(current.map((provider) => runProbeOne(provider.id)));
    } catch (error) {
      reportError(error);
    } finally {
      setProbingAll(false);
    }
  }, [runProbeOne]);

  useEffect(() => {
    void runProbeAll();
  }, [runProbeAll]);

  useEffect(() => {
    if (workspaces.length === 0) {
      void useWorkspacesStore
        .getState()
        .load()
        .catch(() => undefined);
    }
  }, [workspaces.length]);

  useEffect(() => {
    if (
      selectedProvider &&
      readyProviders.some((provider) => provider.id === selectedProvider)
    ) {
      return;
    }
    const preferred =
      settings.defaultProvider &&
      readyProviders.some(
        (provider) => provider.id === settings.defaultProvider,
      )
        ? settings.defaultProvider
        : (readyProviders[0]?.id ?? null);
    setSelectedProvider(preferred);
  }, [readyProviders, selectedProvider, settings.defaultProvider]);

  const handleCopyCommand = async (provider: ProviderInfo) => {
    const command = getProviderLoginCommand(provider);
    const ok = await copyTextToClipboard(command);
    if (ok) toast(`已复制登录命令：${command}`);
    else toast("复制失败，请手动输入命令", "error");
  };

  const addWorkspacePath = useCallback(async (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setPathError("请输入有效的本地文件夹路径。");
      return;
    }
    setPathError(null);
    setAddingWorkspace(true);
    try {
      const ws = await useWorkspacesStore.getState().add(trimmed);
      setPathInput("");
      toast(`已添加工作区：${ws.name}`);
    } catch (error) {
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : String(error);
      setPathError(message);
      reportError(error);
    } finally {
      setAddingWorkspace(false);
    }
  }, []);

  const dropzone = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (step !== 2) return;
    return listenForNativeDrop(
      () => [dropzone.current],
      ([path]) => {
        if (path) void addWorkspacePath(path);
      },
    );
  }, [step, addWorkspacePath]);

  const handleSubmitPath = (event: FormEvent) => {
    event.preventDefault();
    void addWorkspacePath(pathInput);
  };

  const handleBrowseFolder = async () => {
    if (isMockApi) {
      pathInputRef.current?.focus();
      if (!pathInput.trim()) {
        setPathInput("D:\\工作空间\\示例项目");
      }
      return;
    }
    try {
      const picked = await invoke<string | null>("plugin:dialog|open", {
        options: {
          directory: true,
          multiple: false,
          title: "添加工作区文件夹",
        },
      });
      if (picked?.trim()) {
        await addWorkspacePath(picked);
      }
    } catch (error) {
      reportError(error);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);

    const droppedFile = event.dataTransfer.files?.[0] as
      | (File & { path?: string })
      | undefined;
    const rawCandidate =
      droppedFile?.path ||
      event.dataTransfer.getData("text/uri-list") ||
      event.dataTransfer.getData("text/plain");
    const normalized = rawCandidate ? normalizeDroppedPath(rawCandidate) : null;
    if (normalized) {
      void addWorkspacePath(normalized);
      return;
    }
    setPathError(
      "浏览器安全策略未暴露完整绝对路径，请在下方输入框粘贴文件夹路径后添加。",
    );
    pathInputRef.current?.focus();
  };

  const handleFinish = async () => {
    setFinishing(true);
    try {
      await saveSettings({
        onboarded: true,
        defaultProvider: selectedProvider,
      });
      openNewTask();
      toast("初始配置已完成，可以开始新建任务");
    } catch (error) {
      reportError(error);
    } finally {
      setFinishing(false);
    }
  };

  return (
    <div className="onboarding-page" data-step={step}>
      <div className="onboarding-card">
        <header className="onboarding-header">
          <div className="onboarding-brand">
            <span className="onboarding-logo" aria-hidden="true" />
            <div>
              <h1>欢迎使用 Braid</h1>
              <p>在一个工作台中并行调度 agy、Codex 与 Claude Code。</p>
            </div>
          </div>
          <ol className="onboarding-stepper" aria-label="引导步骤">
            {stepItems.map((item) => {
              const current = step === item.id;
              const completed = step > item.id;
              return (
                <li
                  key={item.id}
                  className="onboarding-step-item"
                  data-current={current}
                  data-completed={completed}
                >
                  <button
                    type="button"
                    className="onboarding-step-btn"
                    aria-current={current ? "step" : undefined}
                    onClick={() => {
                      if (
                        item.id <= step ||
                        (item.id === 3 && workspaces.length > 0)
                      ) {
                        setStep(item.id);
                      }
                    }}
                  >
                    <span className="onboarding-step-index">
                      {completed ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        item.id
                      )}
                    </span>
                    <span className="onboarding-step-text">
                      <strong>{item.title}</strong>
                      <span>{item.subtitle}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </header>

        <div className="onboarding-body">
          {step === 1 && (
            <section
              className="onboarding-step-panel"
              aria-labelledby="onboarding-step1-h"
            >
              <div className="onboarding-panel-head">
                <div>
                  <h2 id="onboarding-step1-h">第 1 步：检测本地 Provider</h2>
                  <p>
                    Braid 直接复用各 CLI 的本机登录与配额，不保存任何模型凭据。
                  </p>
                </div>
                <Button
                  disabled={probingAll}
                  onClick={() => void runProbeAll()}
                >
                  <RefreshCw
                    size={13}
                    aria-hidden="true"
                    className={probingAll ? "onboarding-spin" : undefined}
                  />
                  {probingAll ? "检测中…" : "重新检测"}
                </Button>
              </div>

              <div className="onboarding-provider-list">
                {sortedProviders.map((provider) => {
                  const probing = Boolean(probingIds[provider.id]);
                  const effectiveStatus: ProviderStatus = probing
                    ? "checking"
                    : provider.status;
                  const hint = getProviderStatusHint(provider);
                  const loginCommand = getProviderLoginCommand(provider);

                  return (
                    <div
                      key={provider.id}
                      className="onboarding-provider-row"
                      data-provider-id={provider.id}
                      data-status={effectiveStatus}
                    >
                      <div className="onboarding-provider-top">
                        <div className="onboarding-provider-title">
                          <ProviderDot
                            provider={provider.id}
                            muted={effectiveStatus !== "ready"}
                          />
                          <strong>{provider.displayName || provider.id}</strong>
                          <StepStatusBadge status={effectiveStatus} />
                        </div>
                        <div className="onboarding-provider-actions">
                          <Button
                            variant="ghost"
                            disabled={probing}
                            onClick={() => void runProbeOne(provider.id)}
                          >
                            <RefreshCw
                              size={12}
                              aria-hidden="true"
                              className={
                                probing ? "onboarding-spin" : undefined
                              }
                            />
                            重检
                          </Button>
                          {effectiveStatus !== "ready" && (
                            <Button
                              onClick={() => void handleCopyCommand(provider)}
                            >
                              <Copy size={12} aria-hidden="true" />
                              复制登录命令
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="onboarding-provider-meta">
                        <span>版本：{provider.version ?? "未检测到"}</span>
                        <span
                          className="onboarding-mono"
                          title={provider.executable ?? undefined}
                        >
                          {provider.executable ?? "未检测到可执行路径"}
                        </span>
                      </div>

                      {hint && (
                        <div className="onboarding-provider-hint">
                          <span>{hint}</span>
                          {effectiveStatus === "notLoggedIn" && (
                            <code className="onboarding-cmd">
                              {loginCommand}
                            </code>
                          )}
                        </div>
                      )}

                      {isMockApi && (
                        <div className="onboarding-mock-row">
                          <span>Mock 状态</span>
                          <div>
                            {mockStatusOptions.map((choice) => (
                              <button
                                key={choice.status}
                                type="button"
                                className="onboarding-mock-pill"
                                data-active={provider.status === choice.status}
                                onClick={() =>
                                  setMockProviderStatus(
                                    provider.id,
                                    choice.status,
                                  )
                                }
                              >
                                {choice.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div
                className="onboarding-summary-bar"
                data-ready={readyProviders.length > 0}
              >
                {readyProviders.length > 0 ? (
                  <span>
                    已检测到 {readyProviders.length} / {sortedProviders.length}{" "}
                    个可用 Provider，可立即开始使用。
                  </span>
                ) : (
                  <span>
                    暂未检测到可用
                    Provider。可在终端完成后点击“重新检测”，或先继续添加工作区。
                  </span>
                )}
              </div>
            </section>
          )}

          {step === 2 && (
            <section
              className="onboarding-step-panel"
              aria-labelledby="onboarding-step2-h"
            >
              <div className="onboarding-panel-head">
                <div>
                  <h2 id="onboarding-step2-h">第 2 步：添加工作区</h2>
                  <p>
                    添加一个或多个本地代码仓库作为工作区，支持含空格与中文的路径。
                  </p>
                </div>
              </div>

              {/* biome-ignore lint/a11y/noStaticElementInteractions: Drag-and-drop dropzone supplements explicit button and text input controls. */}
              <div
                className="onboarding-dropzone"
                ref={dropzone}
                data-dragging={dragging}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={handleDrop}
              >
                <Upload size={18} aria-hidden="true" />
                <p>将项目文件夹拖放到此处，或选择本地目录</p>
                <Button onClick={() => void handleBrowseFolder()}>
                  <FolderOpen size={14} aria-hidden="true" />
                  选择文件夹
                </Button>
              </div>

              <form
                className="onboarding-path-form"
                onSubmit={handleSubmitPath}
              >
                <Input
                  ref={pathInputRef}
                  aria-label="工作区文件夹路径"
                  placeholder="输入本地文件夹路径，例如 D:\工作空间\my-project"
                  value={pathInput}
                  onChange={(event) => {
                    setPathInput(event.target.value);
                    if (pathError) setPathError(null);
                  }}
                />
                <Button
                  type="submit"
                  variant="primary"
                  disabled={addingWorkspace}
                >
                  <FolderPlus size={14} aria-hidden="true" />
                  添加工作区
                </Button>
              </form>

              {pathError && (
                <p className="onboarding-error-text" role="alert">
                  {pathError}
                </p>
              )}

              <div className="onboarding-ws-section">
                <div className="onboarding-ws-heading">
                  <span>已添加工作区（{workspaces.length}）</span>
                </div>
                {workspaces.length === 0 ? (
                  <p className="onboarding-empty-ws">
                    稍后也可以从侧栏添加工作区。
                  </p>
                ) : (
                  <ul className="onboarding-ws-list">
                    {workspaces.map((ws) => (
                      <li key={ws.id} className="onboarding-ws-item">
                        <div className="onboarding-ws-info">
                          <div className="onboarding-ws-name-row">
                            <strong>{ws.name}</strong>
                            {ws.isGit && (
                              <Chip className="onboarding-git-chip">
                                <GitBranch size={11} aria-hidden="true" />
                                Git
                              </Chip>
                            )}
                          </div>
                          <span className="onboarding-mono" title={ws.path}>
                            {ws.path}
                          </span>
                        </div>
                        <IconButton
                          label={`移除工作区 ${ws.name}`}
                          onClick={() => {
                            void useWorkspacesStore
                              .getState()
                              .remove(ws.id)
                              .catch(reportError);
                          }}
                        >
                          <Trash2 size={14} />
                        </IconButton>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}

          {step === 3 && (
            <section
              className="onboarding-step-panel"
              aria-labelledby="onboarding-step3-h"
            >
              <div className="onboarding-panel-head">
                <div>
                  <h2 id="onboarding-step3-h">第 3 步：默认 Provider 与外观</h2>
                  <p>以下设置均可稍后在设置页（Ctrl+,）中随时调整。</p>
                </div>
              </div>

              <div className="onboarding-pref-group">
                <span className="onboarding-pref-label">默认 Provider</span>
                <div
                  className="onboarding-provider-grid"
                  role="radiogroup"
                  aria-label="选择默认 Provider"
                >
                  {sortedProviders.map((provider) => {
                    const ready = provider.status === "ready";
                    const active = selectedProvider === provider.id;
                    return (
                      <label
                        key={provider.id}
                        className="onboarding-choice-card"
                        data-active={active}
                        data-disabled={!ready || undefined}
                      >
                        <input
                          type="radio"
                          className="sr-only"
                          name="onboarding-default-provider"
                          value={provider.id}
                          checked={active}
                          disabled={!ready}
                          onChange={() => setSelectedProvider(provider.id)}
                        />
                        <span className="onboarding-choice-head">
                          <ProviderDot provider={provider.id} muted={!ready} />
                          <strong>{provider.displayName || provider.id}</strong>
                        </span>
                        <span className="onboarding-choice-sub">
                          {ready
                            ? (provider.version ?? "可用")
                            : `${providerStatusLabels[provider.status]} · 不可选`}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="onboarding-pref-group">
                <span className="onboarding-pref-label">主题外观</span>
                <div
                  className="onboarding-theme-grid"
                  role="radiogroup"
                  aria-label="选择主题外观"
                >
                  {themeChoices.map((choice) => {
                    const Icon = choice.icon;
                    const active = settings.theme === choice.value;
                    return (
                      <label
                        key={choice.value}
                        className="onboarding-choice-card"
                        data-active={active}
                      >
                        <input
                          type="radio"
                          className="sr-only"
                          name="onboarding-theme"
                          value={choice.value}
                          checked={active}
                          onChange={() => {
                            void setTheme(choice.value).catch(reportError);
                          }}
                        />
                        <span className="onboarding-choice-head">
                          <Icon size={14} aria-hidden="true" />
                          <strong>{choice.label}</strong>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="onboarding-pref-group">
                <span className="onboarding-pref-label">界面密度</span>
                <div
                  className="onboarding-density-grid"
                  role="radiogroup"
                  aria-label="选择界面密度"
                >
                  {densityChoices.map((choice) => {
                    const active = settings.density === choice.value;
                    return (
                      <label
                        key={choice.value}
                        className="onboarding-choice-card"
                        data-active={active}
                      >
                        <input
                          type="radio"
                          className="sr-only"
                          name="onboarding-density"
                          value={choice.value}
                          checked={active}
                          onChange={() => {
                            void setDensity(choice.value).catch(reportError);
                          }}
                        />
                        <span className="onboarding-choice-head">
                          <strong>{choice.label}</strong>
                        </span>
                        <span className="onboarding-choice-sub">
                          {choice.hint}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </section>
          )}
        </div>

        <footer className="onboarding-footer">
          <div className="onboarding-footer-left">
            {step > 1 && (
              <Button onClick={() => setStep((step - 1) as Step)}>
                <ArrowLeft size={14} aria-hidden="true" />
                上一步
              </Button>
            )}
          </div>
          <div className="onboarding-footer-right">
            {step === 1 && (
              <Button variant="primary" onClick={() => setStep(2)}>
                下一步
                <ArrowRight size={14} aria-hidden="true" />
              </Button>
            )}
            {step === 2 && (
              <>
                {workspaces.length === 0 && (
                  <Button onClick={() => setStep(3)}>跳过，先自由对话</Button>
                )}
                <Button
                  variant="primary"
                  disabled={workspaces.length === 0}
                  onClick={() => setStep(3)}
                >
                  下一步
                  <ArrowRight size={14} aria-hidden="true" />
                </Button>
              </>
            )}
            {step === 3 && (
              <Button
                variant="primary"
                disabled={finishing}
                onClick={() => void handleFinish()}
              >
                <Check size={14} aria-hidden="true" />
                {finishing ? "保存中…" : "完成并开始使用"}
              </Button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
