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
import { type MessageKey, useT } from "../../i18n";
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
  useProviderConfigsStore,
} from "../settings/provider-meta";
import "./onboarding.css";

type Step = 1 | 2 | 3;

const stepItems: readonly {
  id: Step;
  titleKey: MessageKey;
  subtitleKey: MessageKey;
}[] = [
  {
    id: 1,
    titleKey: "onboarding.step1.title",
    subtitleKey: "onboarding.step1.subtitle",
  },
  {
    id: 2,
    titleKey: "onboarding.step2.title",
    subtitleKey: "onboarding.step2.subtitle",
  },
  {
    id: 3,
    titleKey: "onboarding.step3.title",
    subtitleKey: "onboarding.step3.subtitle",
  },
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
  labelKey: MessageKey;
  icon: typeof Moon;
}[] = [
  { value: "dark", labelKey: "theme.dark", icon: Moon },
  { value: "light", labelKey: "theme.light", icon: Sun },
  { value: "system", labelKey: "theme.system", icon: Monitor },
];

const densityChoices: readonly {
  value: Density;
  labelKey: MessageKey;
  hintKey: MessageKey;
}[] = [
  {
    value: "compact",
    labelKey: "settings.appearance.densityCompact",
    hintKey: "onboarding.step3.compactHint",
  },
  {
    value: "comfortable",
    labelKey: "settings.appearance.densityComfortable",
    hintKey: "onboarding.step3.comfortableHint",
  },
];

const mockStatusOptions: readonly {
  status: Exclude<ProviderStatus, "checking">;
  labelKey: MessageKey;
}[] = [
  { status: "ready", labelKey: "status.provider.ready" },
  { status: "notLoggedIn", labelKey: "status.provider.notLoggedIn" },
  { status: "notInstalled", labelKey: "status.provider.notInstalled" },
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
  useT();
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
  const t = useT();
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
      await useProviderConfigsStore
        .getState()
        .loadConfig(providerId)
        .catch(() => undefined);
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
    if (ok) toast(t("settings.providers.copiedLogin", { cmd: command }));
    else toast(t("onboarding.copyFailedManual"), "error");
  };

  const addWorkspacePath = useCallback(
    async (rawPath: string) => {
      const trimmed = rawPath.trim();
      if (!trimmed) {
        setPathError(t("onboarding.step2.pathRequired"));
        return;
      }
      setPathError(null);
      setAddingWorkspace(true);
      try {
        const ws = await useWorkspacesStore.getState().add(trimmed);
        setPathInput("");
        toast(t("onboarding.step2.addedToast", { name: ws.name }));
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
    },
    [t],
  );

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
        setPathInput(t("onboarding.step2.samplePath"));
      }
      return;
    }
    try {
      const picked = await invoke<string | null>("plugin:dialog|open", {
        options: {
          directory: true,
          multiple: false,
          title: t("actions.addWorkspaceTitle"),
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
    setPathError(t("onboarding.step2.dropFallbackError"));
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
      toast(t("onboarding.finishedToast"));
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
              <h1>{t("onboarding.welcome")}</h1>
              <p>{t("onboarding.tagline")}</p>
            </div>
          </div>
          <ol
            className="onboarding-stepper"
            aria-label={t("onboarding.stepperAria")}
          >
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
                      <strong>{t(item.titleKey)}</strong>
                      <span>{t(item.subtitleKey)}</span>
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
                  <h2 id="onboarding-step1-h">
                    {t("onboarding.step1.heading")}
                  </h2>
                  <p>{t("onboarding.step1.desc")}</p>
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
                  {probingAll
                    ? t("settings.providers.probing")
                    : t("settings.providers.reprobe")}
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
                            {t("onboarding.step1.reprobeShort")}
                          </Button>
                          {effectiveStatus !== "ready" && (
                            <Button
                              onClick={() => void handleCopyCommand(provider)}
                            >
                              <Copy size={12} aria-hidden="true" />
                              {t("settings.providers.copyLoginCmd")}
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="onboarding-provider-meta">
                        <span>
                          {t("onboarding.step1.versionPrefix", {
                            version:
                              provider.version ?? t("common.notDetected"),
                          })}
                        </span>
                        <span
                          className="onboarding-mono"
                          title={provider.executable ?? undefined}
                        >
                          {provider.executable ??
                            t("onboarding.step1.noExecutable")}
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
                          <span>{t("onboarding.step1.mockStatus")}</span>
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
                                {t(choice.labelKey)}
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
                    {t("onboarding.step1.summaryReady", {
                      ready: readyProviders.length,
                      total: sortedProviders.length,
                    })}
                  </span>
                ) : (
                  <span>{t("onboarding.step1.summaryNone")}</span>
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
                  <h2 id="onboarding-step2-h">
                    {t("onboarding.step2.heading")}
                  </h2>
                  <p>{t("onboarding.step2.desc")}</p>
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
                <p>{t("onboarding.step2.dropPrompt")}</p>
                <Button onClick={() => void handleBrowseFolder()}>
                  <FolderOpen size={14} aria-hidden="true" />
                  {t("onboarding.step2.chooseFolder")}
                </Button>
              </div>

              <form
                className="onboarding-path-form"
                onSubmit={handleSubmitPath}
              >
                <Input
                  ref={pathInputRef}
                  aria-label={t("onboarding.step2.pathAria")}
                  placeholder={t("onboarding.step2.pathPlaceholder")}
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
                  {t("sidebar.addWorkspace")}
                </Button>
              </form>

              {pathError && (
                <p className="onboarding-error-text" role="alert">
                  {pathError}
                </p>
              )}

              <div className="onboarding-ws-section">
                <div className="onboarding-ws-heading">
                  <span>
                    {t("onboarding.step2.addedCount", {
                      count: workspaces.length,
                    })}
                  </span>
                </div>
                {workspaces.length === 0 ? (
                  <p className="onboarding-empty-ws">
                    {t("onboarding.step2.empty")}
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
                          label={t("onboarding.step2.removeAria", {
                            name: ws.name,
                          })}
                          onClick={() => {
                            void useWorkspacesStore
                              .getState()
                              .remove(ws.id)
                              .catch(reportError);
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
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
                  <h2 id="onboarding-step3-h">
                    {t("onboarding.step3.heading")}
                  </h2>
                  <p>{t("onboarding.step3.desc")}</p>
                </div>
              </div>

              <div className="onboarding-pref-group">
                <span className="onboarding-pref-label">
                  {t("onboarding.step3.defaultProvider")}
                </span>
                <div
                  className="onboarding-provider-grid"
                  role="radiogroup"
                  aria-label={t("onboarding.step3.defaultProviderAria")}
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
                            ? (provider.version ?? t("status.provider.ready"))
                            : t("onboarding.step3.notSelectable", {
                                status: providerStatusLabels[provider.status],
                              })}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="onboarding-pref-group">
                <span className="onboarding-pref-label">
                  {t("onboarding.step3.theme")}
                </span>
                <div
                  className="onboarding-theme-grid"
                  role="radiogroup"
                  aria-label={t("onboarding.step3.themeAria")}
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
                          <strong>{t(choice.labelKey)}</strong>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="onboarding-pref-group">
                <span className="onboarding-pref-label">
                  {t("onboarding.step3.density")}
                </span>
                <div
                  className="onboarding-density-grid"
                  role="radiogroup"
                  aria-label={t("onboarding.step3.densityAria")}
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
                          <strong>{t(choice.labelKey)}</strong>
                        </span>
                        <span className="onboarding-choice-sub">
                          {t(choice.hintKey)}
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
                {t("onboarding.prev")}
              </Button>
            )}
          </div>
          <div className="onboarding-footer-right">
            {step === 1 && (
              <Button variant="primary" onClick={() => setStep(2)}>
                {t("onboarding.next")}
                <ArrowRight size={14} aria-hidden="true" />
              </Button>
            )}
            {step === 2 && (
              <>
                {workspaces.length === 0 && (
                  <Button onClick={() => setStep(3)}>
                    {t("onboarding.skip")}
                  </Button>
                )}
                <Button
                  variant="primary"
                  disabled={workspaces.length === 0}
                  onClick={() => setStep(3)}
                >
                  {t("onboarding.next")}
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
                {finishing ? t("common.saving") : t("onboarding.finish")}
              </Button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
