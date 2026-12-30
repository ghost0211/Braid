import type { ApprovalPolicy, Effort } from "@braid/protocol-ts";
import {
  Check,
  Columns2,
  Folder,
  FolderPlus,
  MessageSquare,
  Server,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { addWorkspace, reportError } from "../../app/actions";
import {
  Button,
  DropdownMenu,
  IconButton,
  Switch,
  Tooltip,
} from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { useProviderAuthStore } from "../../stores/provider-auth";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  parseRemoteProviderId,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import "../compare/compare.css";
import { ContextWindowRing } from "../usage/ContextWindowRing";
import { AgentRecommendationBanner } from "./AgentRecommendationBanner";
import {
  mergeAuthSlashCommands,
  parseAuthSlashCommand,
  supportsBuiltinAuthCommand,
} from "./auth-commands";
import { BranchPicker } from "./BranchPicker";
import { ModelEffortPicker } from "./ModelEffortPicker";
import {
  alignEffortForModel,
  approvalLabels,
  approvalOptions,
  useProviderCommands,
  useProviderModels,
} from "./options";
import { PromptEditor } from "./PromptEditor";
import {
  buildPrompt,
  emptyDraft,
  hasPrompt,
  type PromptDraft,
  promptError,
} from "./prompt";
import {
  hasPendingSshLocalAttachments,
  mergeUploadedFileCache,
  prepareDraftForSshHost,
  resolveDraftPathsSync,
  resolveTaskSshHostId,
} from "./ssh-attachments";
import {
  VoiceInputButton,
  type VoiceSelectionSnapshot,
} from "./VoiceInputButton";
import { insertTranscribedText } from "./voice-recorder";

// Enabled in WP-31: git workspaces can run tasks in an isolated worktree.
const worktreeEnabled = true;

const NEW_TASK_HISTORY_KEY = "braid:new-task-prompt-history";
const MAX_NEW_TASK_HISTORY = 30;
const MAX_RECENT_PROJECTS = 4;

const WORKSPACE_STARTERS: readonly {
  id: string;
  labelKey: MessageKey;
  promptKey: MessageKey;
}[] = [
  {
    id: "architecture",
    labelKey: "composer.newTask.starter.architecture.label",
    promptKey: "composer.newTask.starter.architecture.prompt",
  },
  {
    id: "debug",
    labelKey: "composer.newTask.starter.debug.label",
    promptKey: "composer.newTask.starter.debug.prompt",
  },
  {
    id: "tests",
    labelKey: "composer.newTask.starter.tests.label",
    promptKey: "composer.newTask.starter.tests.prompt",
  },
  {
    id: "review",
    labelKey: "composer.newTask.starter.review.label",
    promptKey: "composer.newTask.starter.review.prompt",
  },
];

const FREE_CHAT_STARTERS: readonly {
  id: string;
  labelKey: MessageKey;
  promptKey: MessageKey;
}[] = [
  {
    id: "plan",
    labelKey: "composer.newTask.starter.plan.label",
    promptKey: "composer.newTask.starter.plan.prompt",
  },
  {
    id: "explain",
    labelKey: "composer.newTask.starter.explain.label",
    promptKey: "composer.newTask.starter.explain.prompt",
  },
  {
    id: "docs",
    labelKey: "composer.newTask.starter.docs.label",
    promptKey: "composer.newTask.starter.docs.prompt",
  },
];

function loadNewTaskHistory(): string[] {
  try {
    const raw = localStorage.getItem(NEW_TASK_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(-MAX_NEW_TASK_HISTORY);
  } catch {
    return [];
  }
}

function recordNewTaskHistory(
  prev: readonly string[],
  prompt: string,
): string[] {
  const trimmed = prompt.trim();
  if (!trimmed) return [...prev];
  const next = prev
    .filter((entry) => entry !== trimmed)
    .concat(trimmed)
    .slice(-MAX_NEW_TASK_HISTORY);
  try {
    localStorage.setItem(NEW_TASK_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or disabled storage errors.
  }
  return next;
}

/** Codex-style minimalist New Chat view supporting both project-free and project-bound sessions. */
export function NewTaskView() {
  const t = useT();
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore(
    (state) => state.activeWorkspaceId,
  );
  const setActiveWorkspace = useWorkspacesStore(
    (state) => state.setActiveWorkspace,
  );
  const refreshWorkspaceGit = useWorkspacesStore((state) => state.refreshGit);
  const tasks = useTasksStore((state) => state.tasks);
  const selectedWorkspaceId = useUiStore((state) => state.newTaskWorkspaceId);
  const setNewTaskWorkspaceId = useUiStore(
    (state) => state.setNewTaskWorkspaceId,
  );
  const allProviders = useProvidersStore((state) => state.providers);
  const providerConfigs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);
  const settings = useSettingsStore((state) => state.settings);

  const workspace =
    workspaces.find(({ id }) => id === selectedWorkspaceId) ?? null;
  const sshHostId = workspace?.sshHostId;
  const sshHost = hosts.find(({ id }) => id === sshHostId);
  const enabledHostIds = useMemo(
    () => new Set(hosts.filter((h) => h.enabled).map((h) => h.id)),
    [hosts],
  );
  const providers = allProviders.filter(({ id, status }) => {
    if (providerConfigs[id]?.enabled === false) return false;
    if (sshHostId) {
      return (
        Boolean(sshHost?.enabled) &&
        status === "ready" &&
        id.startsWith(`ssh:${sshHostId}:`)
      );
    }
    if (workspace) {
      return !id.startsWith("ssh:");
    }
    const remote = parseRemoteProviderId(id);
    if (remote) {
      return status === "ready" && enabledHostIds.has(remote.hostId);
    }
    return true;
  });
  const draftId = `new:${workspace?.id ?? SCRATCH_WORKSPACE_ID}`;
  const draft = useDraftsStore((state) => state.drafts[draftId] ?? emptyDraft);

  const creating = useRef(false);
  const [pending, setPending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [providerId, setProviderId] = useState<string>();
  const [modelId, setModelId] = useState<string>();
  const [effort, setEffort] = useState<Effort | null>();
  const [approval, setApproval] = useState<ApprovalPolicy>();
  const [worktreeOverride, setWorktreeOverride] = useState<{
    workspaceId: string;
    value: boolean;
  } | null>(null);
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [recentPrompts, setRecentPrompts] = useState<string[]>(() =>
    loadNewTaskHistory(),
  );
  const [optionsWorkspaceId, setOptionsWorkspaceId] =
    useState(selectedWorkspaceId);

  function resetProjectOptions() {
    setWorktreeOverride(null);
    setProviderId(undefined);
    setModelId(undefined);
    setEffort(undefined);
    setApproval(undefined);
    setBaseBranch(null);
  }

  if (optionsWorkspaceId !== selectedWorkspaceId) {
    setOptionsWorkspaceId(selectedWorkspaceId);
    resetProjectOptions();
  }

  useEffect(() => {
    if (
      !workspace ||
      workspace.isGit ||
      workspace.id === SCRATCH_WORKSPACE_ID
    ) {
      return;
    }
    void refreshWorkspaceGit(workspace.id);
  }, [workspace, refreshWorkspaceGit]);

  const canUseWorktree = Boolean(worktreeEnabled && workspace?.isGit);
  const worktree = canUseWorktree
    ? worktreeOverride !== null &&
      worktreeOverride.workspaceId === workspace?.id
      ? worktreeOverride.value
      : (workspace?.defaultUseWorktree ?? settings.defaultUseWorktree)
    : false;

  const ready = providers.filter(({ status }) => status === "ready");
  const provider =
    [providerId, workspace?.defaultProvider, settings.defaultProvider]
      .map((preferred) => ready.find(({ id }) => id === preferred))
      .find(Boolean) ??
    ready.find(({ id }) => !id.startsWith("ssh:")) ??
    ready[0];
  const { models, failed: modelListFailed } = useProviderModels(provider?.id);
  const { commands: rawCommands, pending: commandsPending } =
    useProviderCommands(provider?.id, workspace?.id ?? null);
  const commands = mergeAuthSlashCommands(provider?.id, rawCommands);
  const workspaceModel =
    workspace?.defaultModel &&
    (!workspace.defaultProvider || provider?.id === workspace.defaultProvider)
      ? models.find(({ id }) => id === workspace.defaultModel)
      : undefined;
  const globalModel =
    settings.defaultModel &&
    (!settings.defaultProvider || provider?.id === settings.defaultProvider)
      ? models.find(({ id }) => id === settings.defaultModel)
      : undefined;
  const model =
    models.find(({ id }) => id === modelId) ??
    workspaceModel ??
    globalModel ??
    models.find(({ isDefault }) => isDefault) ??
    models[0];
  const activeEffort = alignEffortForModel(
    effort !== undefined
      ? effort
      : (workspace?.defaultEffort ?? settings.defaultEffort),
    model,
  );
  const policy =
    approval ??
    workspace?.defaultApprovalPolicy ??
    settings.defaultApprovalPolicy;
  const enterLabel = settings.enterToSend ? "Enter" : "Shift+Enter";

  function selectProject(id: string | null) {
    setNewTaskWorkspaceId(id);
    if (id) {
      setActiveWorkspace(id);
    }
    if (id === selectedWorkspaceId) resetProjectOptions();
  }

  function handleSelectProvider(nextProviderId: string) {
    setProviderId(nextProviderId);
    setModelId(undefined);
    setEffort(undefined);
  }

  async function submit(next: PromptDraft, keepOpen: boolean) {
    if (!provider || creating.current) return;
    const liveDraft = useDraftsStore.getState().drafts[draftId] ?? next;
    if (!hasPrompt(liveDraft)) return;
    if (liveDraft.images.length === 0 && !liveDraft.files?.length) {
      const authCmd = parseAuthSlashCommand(liveDraft.text);
      if (authCmd) {
        const support = supportsBuiltinAuthCommand(provider.id);
        if (
          (authCmd.action === "login" && support.login) ||
          (authCmd.action === "logout" && support.logout)
        ) {
          setError("");
          useDraftsStore.getState().clear(draftId, liveDraft);
          if (authCmd.action === "login") {
            useProviderAuthStore
              .getState()
              .openLogin(provider.id, authCmd.target);
          } else {
            useProviderAuthStore
              .getState()
              .openLogout(provider.id, authCmd.target);
          }
          return;
        }
      }
    }
    creating.current = true;
    setPending(true);
    setError("");
    const before = useUiStore.getState();
    const targetWorkspaceId = workspace?.id ?? "";
    const targetSshHostId = resolveTaskSshHostId(
      workspace?.id,
      provider.id,
      workspaces,
    );
    let prepared = liveDraft;
    const needsUpload = hasPendingSshLocalAttachments(
      liveDraft,
      targetSshHostId,
    );
    if (needsUpload) setUploading(true);
    try {
      if (needsUpload) {
        prepared = await prepareDraftForSshHost(liveDraft, targetSshHostId, {
          onProgress: (updated) => {
            prepared = updated;
          },
        });
        setUploading(false);
      } else {
        prepared = resolveDraftPathsSync(liveDraft, targetSshHostId);
      }
      const initialPrompt = buildPrompt(prepared);
      if (!initialPrompt.length) return;
      const useWorktree = Boolean(
        worktreeEnabled && workspace?.isGit && worktree,
      );
      const task = await api.taskCreate({
        workspaceId: targetWorkspaceId,
        provider: provider.id,
        model: model?.id ?? null,
        effort: activeEffort,
        approvalPolicy: policy,
        useWorktree,
        baseBranch: useWorktree ? baseBranch : null,
        initialPrompt,
      });
      useTasksStore.getState().upsert(task);
      useDraftsStore.getState().clear(draftId, liveDraft);
      if (liveDraft.text.trim()) {
        setRecentPrompts((prev) => recordNewTaskHistory(prev, liveDraft.text));
      }
      const ui = useUiStore.getState();
      if (
        !keepOpen &&
        ui.view === before.view &&
        ui.selectedTaskId === before.selectedTaskId &&
        ui.newTaskWorkspaceId === before.newTaskWorkspaceId
      )
        ui.selectTask(task.id);
    } catch (failure) {
      if (prepared !== liveDraft) {
        useDraftsStore
          .getState()
          .update(draftId, (current) =>
            mergeUploadedFileCache(current, prepared),
          );
      }
      setError(
        t("composer.newTask.createError", { error: promptError(failure) }),
      );
    } finally {
      creating.current = false;
      setUploading(false);
      setPending(false);
    }
  }

  const selectableWorkspaces = workspaces.filter(
    (ws) => !ws.archived || ws.id === workspace?.id,
  );
  const recentWorkspaces = useMemo(() => {
    const latestTaskByWorkspace = new Map<string, number>();
    for (const item of tasks) {
      if (item.archived) continue;
      const prev = latestTaskByWorkspace.get(item.workspaceId) ?? 0;
      if (item.updatedAt > prev) {
        latestTaskByWorkspace.set(item.workspaceId, item.updatedAt);
      }
    }
    return [...selectableWorkspaces]
      .sort((a, b) => {
        const aRecent = latestTaskByWorkspace.get(a.id) ?? 0;
        const bRecent = latestTaskByWorkspace.get(b.id) ?? 0;
        if (bRecent !== aRecent) return bRecent - aRecent;
        if (a.id === activeWorkspaceId && b.id !== activeWorkspaceId) return -1;
        if (b.id === activeWorkspaceId && a.id !== activeWorkspaceId) return 1;
        return b.createdAt - a.createdAt;
      })
      .slice(0, MAX_RECENT_PROJECTS);
  }, [selectableWorkspaces, tasks, activeWorkspaceId]);
  const starters = workspace ? WORKSPACE_STARTERS : FREE_CHAT_STARTERS;
  const policyLabel = approvalLabels[policy];

  function handleVoiceTranscript(
    text: string,
    selection: VoiceSelectionSnapshot,
  ) {
    let nextCaret = 0;
    useDraftsStore.getState().update(draftId, (current) => {
      const merged = insertTranscribedText(
        current.text,
        text,
        selection.start,
        selection.end,
      );
      nextCaret = merged.caret;
      return { ...current, text: merged.text };
    });
    const inputEl = document.querySelector<HTMLTextAreaElement>(
      "[data-braid-composer-input]",
    );
    if (!inputEl) return;
    inputEl.focus();
    window.requestAnimationFrame(() => {
      if (document.activeElement !== inputEl) return;
      inputEl.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function applyStarterPrompt(promptKey: MessageKey) {
    const nextText = t(promptKey);
    useDraftsStore.getState().update(draftId, (current) => ({
      ...current,
      text: nextText,
    }));
    const inputEl = document.querySelector<HTMLTextAreaElement>(
      "[data-braid-composer-input]",
    );
    if (!inputEl) return;
    inputEl.focus();
    window.requestAnimationFrame(() => {
      if (document.activeElement !== inputEl) return;
      const end = inputEl.value.length;
      inputEl.setSelectionRange(end, end);
    });
  }

  return (
    <section className="new-task-view" aria-labelledby="new-task-heading">
      <h1 id="new-task-heading">{t("composer.newTask.heading")}</h1>
      <div className="new-task-input">
        <PromptEditor
          kind="new"
          label={t("composer.newTask.label")}
          placeholder={
            workspace
              ? t("composer.newTask.placeholderWorkspace", {
                  name: workspace.name,
                })
              : t("composer.newTask.placeholderScratch")
          }
          submitLabel={t("composer.newTask.submitLabel")}
          sending={pending}
          workspaceId={workspace?.id ?? null}
          imageSupport={provider?.capabilities.images === true}
          commands={commands}
          commandsPending={commandsPending}
          history={recentPrompts}
          historyKey={draftId}
          draft={draft}
          update={(change) => {
            if (creating.current) return;
            useDraftsStore.getState().update(draftId, change);
          }}
          disabled={!provider}
          readOnly={pending}
          onSubmit={(next, keepOpen) => void submit(next, keepOpen)}
          leftControls={
            <>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-policy-label"
                    data-policy={policy}
                    aria-label={t("compare.launcher.approvalLabel")}
                    disabled={pending}
                  >
                    {policy === "fullAuto" && (
                      <span className="prompt-policy-dot" aria-hidden="true" />
                    )}
                    {policyLabel}
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="start" side="top" sideOffset={8}>
                  <DropdownMenu.Label className="ui-menu-label">
                    {t("compare.launcher.approvalLabel")}
                  </DropdownMenu.Label>
                  {approvalOptions.map((option) => (
                    <DropdownMenu.Item
                      key={option.value}
                      className="ui-menu-item"
                      data-danger={option.value === "fullAuto" || undefined}
                      onSelect={() => setApproval(option.value)}
                    >
                      <span>{option.label}</span>
                      {option.value === policy && (
                        <Check
                          size={14}
                          className="prompt-menu-check"
                          aria-hidden="true"
                        />
                      )}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Root>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-project-trigger"
                    aria-label={t("composer.newTask.selectProject")}
                    disabled={pending}
                  >
                    {sshHostId ? (
                      <Server size={14} aria-hidden="true" />
                    ) : workspace ? (
                      <Folder size={13} aria-hidden="true" />
                    ) : (
                      <MessageSquare size={13} aria-hidden="true" />
                    )}
                    <span>
                      {workspace
                        ? workspace.name
                        : t("composer.newTask.noProject")}
                    </span>
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="start" side="top" sideOffset={8}>
                  <DropdownMenu.Item
                    className="ui-menu-item"
                    onSelect={() => selectProject(null)}
                  >
                    <MessageSquare size={14} aria-hidden="true" />
                    <span>{t("composer.newTask.noProjectFree")}</span>
                    {workspace === null && (
                      <Check
                        size={14}
                        className="prompt-menu-check"
                        aria-hidden="true"
                      />
                    )}
                  </DropdownMenu.Item>
                  {selectableWorkspaces.length > 0 && (
                    <>
                      <DropdownMenu.Separator className="ui-menu-separator" />
                      <DropdownMenu.Label className="ui-menu-label">
                        {t("compare.launcher.projectDirs")}
                      </DropdownMenu.Label>
                      {selectableWorkspaces.map((ws) => (
                        <DropdownMenu.Item
                          key={ws.id}
                          className="ui-menu-item"
                          title={ws.path}
                          onSelect={() => selectProject(ws.id)}
                        >
                          {ws.sshHostId ? (
                            <Server size={14} aria-hidden="true" />
                          ) : (
                            <Folder size={14} aria-hidden="true" />
                          )}
                          <span>{ws.name}</span>
                          {workspace?.id === ws.id && (
                            <Check
                              size={14}
                              className="prompt-menu-check"
                              aria-hidden="true"
                            />
                          )}
                        </DropdownMenu.Item>
                      ))}
                    </>
                  )}
                  <DropdownMenu.Separator className="ui-menu-separator" />
                  <DropdownMenu.Item
                    className="ui-menu-item"
                    onSelect={() => {
                      void addWorkspace().catch(reportError);
                    }}
                  >
                    <FolderPlus size={14} aria-hidden="true" />
                    {t("titlebar.file.addProject")}
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Root>

              {workspace?.isGit && (
                <BranchPicker
                  workspace={workspace}
                  worktree={worktree}
                  baseBranch={baseBranch}
                  onBaseBranchChange={setBaseBranch}
                  disabled={pending}
                />
              )}

              {worktreeEnabled && workspace?.isGit && (
                <Tooltip
                  content={t("composer.newTask.worktreeTooltip")}
                  side="top"
                >
                  <div className="prompt-worktree">
                    <Switch
                      aria-label={t("composer.newTask.worktreeAria")}
                      checked={worktree}
                      onCheckedChange={(checked) => {
                        if (workspace) {
                          setWorktreeOverride({
                            workspaceId: workspace.id,
                            value: checked,
                          });
                        }
                        if (!checked) setBaseBranch(null);
                      }}
                      disabled={pending}
                    />
                    <span>Worktree</span>
                  </div>
                </Tooltip>
              )}
            </>
          }
          rightControls={
            <>
              <ContextWindowRing />
              <ModelEffortPicker
                providers={providers}
                provider={provider}
                models={models}
                selectedModelId={model?.id}
                selectedEffort={activeEffort}
                disabled={pending}
                allowProviderSwitch
                canSwitchModel
                triggerAriaLabel={t("composer.newTask.pickerAria")}
                onSelectProvider={handleSelectProvider}
                onSelectModel={(nextModel) => setModelId(nextModel.id)}
                onSelectEffort={setEffort}
              />
              <VoiceInputButton
                disabled={pending}
                onTranscript={handleVoiceTranscript}
                onVoiceError={setVoiceError}
              />
            </>
          }
        />
        <div className="new-task-shortcuts">
          <span>{t("composer.newTask.shortcutSend", { key: enterLabel })}</span>
          <span>·</span>
          <span>{t("composer.newTask.shortcutKeepOpen")}</span>
          <span>·</span>
          <button
            type="button"
            className="new-task-compare-btn"
            disabled={pending}
            onClick={() =>
              useUiStore.getState().openNewCompare({
                workspaceId: workspace?.id ?? null,
                prompt: draft.text,
              })
            }
          >
            <Columns2 size={13} aria-hidden="true" />
            <span>{t("nav.compareFull")}</span>
          </button>
        </div>
        <AgentRecommendationBanner
          workspaceId={workspace?.id ?? null}
          availableProviders={ready}
          currentProviderId={provider?.id}
          disabled={pending}
          onSelectProvider={handleSelectProvider}
        />
        {(pending || error || !provider || modelListFailed) && (
          <div className="prompt-feedback" role="status">
            {pending
              ? uploading
                ? t("composer.sshUpload.uploading")
                : t("composer.newTask.creating")
              : error ||
                (!provider
                  ? sshHostId
                    ? t("compare.launcher.noSshAgents")
                    : t("composer.newTask.noProvider")
                  : t("composer.newTask.modelsLoadFailed"))}
          </div>
        )}
        {voiceError && (
          <div className="voice-error-banner" role="status">
            <span className="voice-error-banner-text">{voiceError}</span>
            <Button
              type="button"
              variant="ghost"
              className="voice-error-banner-action"
              onClick={() => useUiStore.getState().openSettings("general")}
            >
              {t("voice.openSettings")}
            </Button>
            <IconButton
              label={t("voice.dismissError")}
              onClick={() => setVoiceError(null)}
            >
              <X size={13} aria-hidden="true" />
            </IconButton>
          </div>
        )}
        <div className="new-task-quick-area">
          {recentWorkspaces.length > 0 && (
            <section
              className="new-task-quick-row"
              aria-label={t("composer.newTask.recentProjectsAria")}
            >
              <span className="new-task-quick-label">
                {t("composer.newTask.recentProjectsLabel")}
              </span>
              <div className="new-task-quick-chips">
                {recentWorkspaces.map((ws) => {
                  const selected = workspace?.id === ws.id;
                  return (
                    <button
                      key={ws.id}
                      type="button"
                      className="new-task-quick-chip"
                      aria-pressed={selected}
                      data-active={selected || undefined}
                      title={ws.path}
                      disabled={pending}
                      onClick={() => selectProject(ws.id)}
                    >
                      {ws.sshHostId ? (
                        <Server size={12} aria-hidden="true" />
                      ) : (
                        <Folder size={12} aria-hidden="true" />
                      )}
                      <span>{ws.name}</span>
                    </button>
                  );
                })}
                {workspace !== null && (
                  <button
                    type="button"
                    className="new-task-quick-chip new-task-quick-chip--muted"
                    disabled={pending}
                    onClick={() => selectProject(null)}
                  >
                    <MessageSquare size={12} aria-hidden="true" />
                    <span>{t("composer.newTask.noProject")}</span>
                  </button>
                )}
              </div>
            </section>
          )}
          <section
            className="new-task-quick-row"
            aria-label={t("composer.newTask.startersAria")}
          >
            <div className="new-task-quick-chips new-task-quick-chips--centered">
              {starters.map((starter) => (
                <button
                  key={starter.id}
                  type="button"
                  className="new-task-starter-chip"
                  disabled={pending || !provider}
                  onClick={() => applyStarterPrompt(starter.promptKey)}
                >
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{t(starter.labelKey)}</span>
                </button>
              ))}
            </div>
          </section>
        </div>
      </div>
    </section>
  );
}
