import type {
  ApprovalPolicy,
  Effort,
  ProviderId,
  ProviderInfo,
} from "@braid/protocol-ts";
import {
  Check,
  Columns2,
  Folder,
  FolderPlus,
  Info,
  MessageSquare,
  Plus,
  Server,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { addWorkspace, reportError } from "../../app/actions";
import {
  Button,
  DropdownMenu,
  IconButton,
  ProviderDot,
  ScrollArea,
  Select,
  Switch,
  WorkspaceHeader,
} from "../../components/ui";
import { useT } from "../../i18n";
import { useCompareStore } from "../../stores/compare";
import { useDraftsStore } from "../../stores/drafts";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useUiStore } from "../../stores/ui";
import {
  SCRATCH_WORKSPACE_ID,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { BranchPicker } from "../composer/BranchPicker";
import {
  alignEffortForModel,
  approvalLabels,
  approvalOptions,
  effortLabels,
  providerLabel,
  useProviderModels,
} from "../composer/options";
import { PromptEditor } from "../composer/PromptEditor";
import {
  buildPrompt,
  emptyDraft,
  type PromptDraft,
  promptError,
} from "../composer/prompt";
import {
  mergeUploadedFileCache,
  prepareDraftForSshHost,
} from "../composer/ssh-attachments";
import {
  parseRemoteProviderId,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import "./compare.css";

interface CandidateSlot {
  key: string;
  provider: ProviderId;
  model: string | null;
  effort: Effort | null;
}

const DEFAULT_MODEL_VALUE = "__default__";
const DEFAULT_EFFORT_VALUE = "__default__";

interface CandidateRowProps {
  index: number;
  slot: CandidateSlot;
  readyProviders: readonly ProviderInfo[];
  canRemove: boolean;
  disabled: boolean;
  onChange: (next: CandidateSlot) => void;
  onRemove: () => void;
}

function CompareCandidateRow({
  index,
  slot,
  readyProviders,
  canRemove,
  disabled,
  onChange,
  onRemove,
}: CandidateRowProps) {
  const t = useT();
  const { models } = useProviderModels(slot.provider);

  const resolvedModel = useMemo(() => {
    if (slot.model) {
      const exact = models.find((item) => item.id === slot.model);
      if (exact) return exact;
    }
    return models.find((item) => item.isDefault) ?? models[0];
  }, [models, slot.model]);

  const alignedEffort = alignEffortForModel(slot.effort, resolvedModel);

  const providerOptions = useMemo(
    () =>
      readyProviders.map((provider) => ({
        value: provider.id,
        label: providerLabel(provider),
      })),
    [readyProviders],
  );

  const modelOptions = useMemo(() => {
    if (models.length === 0) {
      return [
        {
          value: DEFAULT_MODEL_VALUE,
          label: t("compare.launcher.defaultModel"),
        },
      ];
    }
    return models.map((model) => ({
      value: model.id,
      label: model.displayName,
    }));
  }, [models, t]);

  const effortOptions = useMemo(() => {
    const efforts = resolvedModel?.efforts ?? [];
    if (efforts.length === 0) return [];
    return [
      {
        value: DEFAULT_EFFORT_VALUE,
        label: t("compare.launcher.defaultEffort"),
      },
      ...efforts.map((effort) => ({
        value: effort,
        label: effortLabels[effort],
      })),
    ];
  }, [resolvedModel, t]);

  return (
    <div
      className="compare-candidate-row"
      data-testid={`compare-candidate-${index}`}
    >
      <div className="compare-candidate-index">
        <ProviderDot provider={slot.provider} />
        <span>#{index + 1}</span>
      </div>

      <Select
        label={t("compare.launcher.candidateProviderAria", {
          index: index + 1,
        })}
        value={slot.provider}
        disabled={disabled || providerOptions.length === 0}
        options={providerOptions}
        onValueChange={(nextProvider) =>
          onChange({
            ...slot,
            provider: nextProvider,
            model: null,
            effort: null,
          })
        }
      />

      <Select
        label={t("compare.launcher.candidateModelAria", { index: index + 1 })}
        value={resolvedModel?.id ?? DEFAULT_MODEL_VALUE}
        disabled={disabled || models.length === 0}
        options={modelOptions}
        onValueChange={(nextModel) => {
          const picked = models.find((item) => item.id === nextModel);
          onChange({
            ...slot,
            model: nextModel === DEFAULT_MODEL_VALUE ? null : nextModel,
            effort: alignEffortForModel(slot.effort, picked),
          });
        }}
      />

      {effortOptions.length > 0 ? (
        <Select
          label={t("compare.launcher.candidateEffortAria", {
            index: index + 1,
          })}
          value={alignedEffort ?? DEFAULT_EFFORT_VALUE}
          disabled={disabled}
          options={effortOptions}
          onValueChange={(nextEffort) =>
            onChange({
              ...slot,
              effort:
                nextEffort === DEFAULT_EFFORT_VALUE
                  ? null
                  : (nextEffort as Effort),
            })
          }
        />
      ) : (
        <span className="compare-candidate-effort-empty">
          {t("compare.launcher.noEffort")}
        </span>
      )}

      <IconButton
        label={t("compare.launcher.removeCandidateAria", { index: index + 1 })}
        disabled={disabled || !canRemove}
        onClick={onRemove}
      >
        <Trash2 size={14} aria-hidden="true" />
      </IconButton>
    </div>
  );
}

let slotCounter = 0;
function nextSlotKey() {
  slotCounter += 1;
  return `slot-${slotCounter}`;
}

function buildDefaultSlots(
  readyProviders: readonly ProviderInfo[],
  defaultEffort: Effort | null,
): CandidateSlot[] {
  if (readyProviders.length === 0) return [];
  const first = readyProviders[0];
  const second = readyProviders[1] ?? readyProviders[0];
  return [
    {
      key: nextSlotKey(),
      provider: first.id,
      model: null,
      effort: defaultEffort,
    },
    {
      key: nextSlotKey(),
      provider: second.id,
      model: null,
      effort: defaultEffort,
    },
  ];
}

/** Form for launching a new 2..=4 candidate multi-agent comparison. */
export function CompareLauncher() {
  const t = useT();
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore(
    (state) => state.activeWorkspaceId,
  );
  const allProviders = useProvidersStore((state) => state.providers);
  const providerConfigs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);
  const settings = useSettingsStore((state) => state.settings);

  const prefill = useUiStore((state) => state.compareDraftPrefill);
  const clearPrefill = useUiStore((state) => state.clearCompareDraftPrefill);
  const selectComparison = useUiStore((state) => state.selectComparison);
  const createComparison = useCompareStore((state) => state.create);

  const initialWorkspaceId =
    prefill !== null
      ? prefill.workspaceId
      : (activeWorkspaceId ??
        workspaces.find((ws) => !ws.archived)?.id ??
        null);

  const [workspaceId, setWorkspaceId] = useState<string | null>(
    initialWorkspaceId,
  );
  const [useWorktree, setUseWorktree] = useState(true);
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [approval, setApproval] = useState<ApprovalPolicy>(
    settings.defaultApprovalPolicy,
  );
  const [slots, setSlots] = useState<CandidateSlot[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const creatingRef = useRef(false);

  const workspace = workspaces.find((ws) => ws.id === workspaceId) ?? null;
  const sshHostId = workspace?.sshHostId ?? null;
  const sshHost = hosts.find((host) => host.id === sshHostId);

  const enabledHostIds = useMemo(
    () => new Set(hosts.filter((host) => host.enabled).map((host) => host.id)),
    [hosts],
  );

  const readyProviders = useMemo(
    () =>
      allProviders.filter((provider) => {
        if (
          provider.status !== "ready" ||
          providerConfigs[provider.id]?.enabled === false
        ) {
          return false;
        }
        if (sshHostId) {
          return (
            Boolean(sshHost?.enabled) &&
            provider.id.startsWith(`ssh:${sshHostId}:`)
          );
        }
        if (workspace) {
          return !provider.id.startsWith("ssh:");
        }
        const remote = parseRemoteProviderId(provider.id);
        return remote ? enabledHostIds.has(remote.hostId) : true;
      }),
    [
      allProviders,
      workspace,
      sshHostId,
      sshHost?.enabled,
      enabledHostIds,
      providerConfigs,
    ],
  );

  const draftId = `compare:${workspace?.id ?? SCRATCH_WORKSPACE_ID}`;
  const draft = useDraftsStore((state) => state.drafts[draftId] ?? emptyDraft);

  // Consume optional prefill coming from NewTaskView.
  useEffect(() => {
    if (!prefill) return;
    setWorkspaceId(prefill.workspaceId);
    const targetDraftId = `compare:${prefill.workspaceId ?? SCRATCH_WORKSPACE_ID}`;
    if (prefill.prompt.trim().length > 0) {
      useDraftsStore.getState().update(targetDraftId, (current) => ({
        ...current,
        text: prefill.prompt,
      }));
    }
    clearPrefill();
  }, [prefill, clearPrefill]);

  // Reset worktree default & candidate slots when workspace or host scope changes.
  useEffect(() => {
    const validIds = new Set(readyProviders.map((p) => p.id));
    setSlots((current) => {
      if (
        current.length >= 2 &&
        current.every((slot) => validIds.has(slot.provider))
      ) {
        return current;
      }
      return buildDefaultSlots(readyProviders, settings.defaultEffort);
    });
  }, [readyProviders, settings.defaultEffort]);

  const effectiveUseWorktree = Boolean(workspace?.isGit && useWorktree);
  const selectableWorkspaces = workspaces.filter(
    (ws) => !ws.archived || ws.id === workspace?.id,
  );
  const anyImageSupport = slots.some((slot) =>
    readyProviders.some(
      (provider) =>
        provider.id === slot.provider && provider.capabilities.images,
    ),
  );

  function handleWorkspaceChange(nextId: string | null) {
    setWorkspaceId(nextId);
    setBaseBranch(null);
    const nextWs = workspaces.find((ws) => ws.id === nextId) ?? null;
    setUseWorktree(Boolean(nextWs?.isGit));
    setError("");
  }

  function handleAddCandidate() {
    if (slots.length >= 4 || readyProviders.length === 0) return;
    const used = new Set(slots.map((slot) => slot.provider));
    const nextProvider =
      readyProviders.find((p) => !used.has(p.id)) ?? readyProviders[0];
    setSlots((prev) => [
      ...prev,
      {
        key: nextSlotKey(),
        provider: nextProvider.id,
        model: null,
        effort: settings.defaultEffort,
      },
    ]);
  }

  async function handleSubmit(nextDraft: PromptDraft) {
    if (creatingRef.current || slots.length < 2) return;
    if (buildPrompt(nextDraft).length === 0) return;
    creatingRef.current = true;
    setPending(true);
    setError("");
    let prepared = nextDraft;
    try {
      prepared = await prepareDraftForSshHost(nextDraft, sshHostId, {
        onProgress: (updated) => {
          prepared = updated;
        },
      });
      const initialPrompt = buildPrompt(prepared);
      if (initialPrompt.length === 0) return;
      const comparison = await createComparison({
        workspaceId: workspace?.id ?? "",
        approvalPolicy: approval,
        useWorktree: effectiveUseWorktree,
        baseBranch: effectiveUseWorktree ? baseBranch : null,
        initialPrompt,
        candidates: slots.map((slot) => ({
          provider: slot.provider,
          model: slot.model,
          effort: slot.effort,
        })),
      });
      useDraftsStore.getState().clear(draftId, nextDraft);
      selectComparison(comparison.id);
    } catch (failure) {
      if (prepared !== nextDraft) {
        useDraftsStore
          .getState()
          .update(draftId, (current) =>
            mergeUploadedFileCache(current, prepared),
          );
      }
      setError(
        t("compare.launcher.createError", { error: promptError(failure) }),
      );
    } finally {
      creatingRef.current = false;
      setPending(false);
    }
  }

  return (
    <div className="compare-launcher-page">
      <WorkspaceHeader
        icon={<Columns2 size={16} aria-hidden="true" />}
        title={t("compare.title")}
      />
      <ScrollArea className="compare-launcher-scroll">
        <div className="compare-launcher">
          <div className="compare-launcher-head">
            <h2 className="compare-launcher-title">
              {t("compare.launcher.title")}
            </h2>
            <p className="compare-launcher-subtitle">
              {t("compare.launcher.subtitle")}
            </p>
          </div>

          <section
            className="compare-launcher-card"
            aria-label={t("compare.launcher.workspaceAria")}
          >
            <div className="compare-launcher-row">
              <div className="compare-launcher-controls">
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className="ui-button"
                      aria-label={t("compare.launcher.selectProject")}
                      disabled={pending}
                    >
                      {sshHostId ? (
                        <Server size={14} aria-hidden="true" />
                      ) : workspace ? (
                        <Folder size={14} aria-hidden="true" />
                      ) : (
                        <MessageSquare size={14} aria-hidden="true" />
                      )}
                      <span>
                        {workspace
                          ? workspace.name
                          : t("compare.launcher.noProject")}
                      </span>
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Content align="start">
                    <DropdownMenu.Item
                      className="ui-menu-item"
                      onSelect={() => handleWorkspaceChange(null)}
                    >
                      <MessageSquare size={14} aria-hidden="true" />
                      <span>{t("compare.launcher.noProject")}</span>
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
                            onSelect={() => handleWorkspaceChange(ws.id)}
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
                  <>
                    <div className="prompt-worktree">
                      <Switch
                        aria-label={t("compare.launcher.worktreeAria")}
                        checked={effectiveUseWorktree}
                        disabled={pending}
                        onCheckedChange={(checked) => {
                          setUseWorktree(checked);
                          if (!checked) setBaseBranch(null);
                        }}
                      />
                      <span>{t("compare.launcher.worktreeLabel")}</span>
                    </div>

                    {effectiveUseWorktree && (
                      <BranchPicker
                        workspace={workspace}
                        worktree={effectiveUseWorktree}
                        baseBranch={baseBranch}
                        onBaseBranchChange={setBaseBranch}
                        disabled={pending}
                      />
                    )}
                  </>
                )}
              </div>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="prompt-ghost-trigger prompt-policy-label"
                    data-policy={approval}
                    aria-label={t("compare.launcher.approvalAria")}
                    disabled={pending}
                  >
                    {approval === "fullAuto" && (
                      <span className="prompt-policy-dot" aria-hidden="true" />
                    )}
                    {approvalLabels[approval]}
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end">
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
                      {option.value === approval && (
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
            </div>

            <div className="compare-launcher-note">
              <Info size={13} aria-hidden="true" />
              <span>
                {effectiveUseWorktree
                  ? t("compare.launcher.worktreeNote")
                  : t("compare.launcher.textOnlyNote")}
              </span>
            </div>
          </section>

          <section
            className="compare-launcher-card"
            aria-label={t("compare.launcher.candidatesAria")}
          >
            <div className="compare-launcher-section-head">
              <div>
                <span className="compare-launcher-label">
                  {t("compare.launcher.candidatesHeading", {
                    count: slots.length,
                  })}
                </span>
                <div className="compare-launcher-hint">
                  {t("compare.launcher.candidatesHint")}
                </div>
              </div>
              <Button
                variant="ghost"
                disabled={
                  pending || slots.length >= 4 || readyProviders.length === 0
                }
                onClick={handleAddCandidate}
              >
                <Plus size={14} aria-hidden="true" />
                <span>{t("compare.launcher.addCandidate")}</span>
              </Button>
            </div>

            {readyProviders.length === 0 ? (
              <div className="compare-launcher-error" role="status">
                {sshHostId
                  ? t("compare.launcher.noSshAgents")
                  : t("compare.launcher.noProviders")}
              </div>
            ) : (
              <div className="compare-candidates-list">
                {slots.map((slot, index) => (
                  <CompareCandidateRow
                    key={slot.key}
                    index={index}
                    slot={slot}
                    readyProviders={readyProviders}
                    canRemove={slots.length > 2}
                    disabled={pending}
                    onChange={(next) =>
                      setSlots((prev) =>
                        prev.map((item) =>
                          item.key === slot.key ? next : item,
                        ),
                      )
                    }
                    onRemove={() =>
                      setSlots((prev) =>
                        prev.length > 2
                          ? prev.filter((item) => item.key !== slot.key)
                          : prev,
                      )
                    }
                  />
                ))}
              </div>
            )}
          </section>

          <section
            className="compare-launcher-prompt"
            aria-label={t("compare.launcher.promptAria")}
          >
            <PromptEditor
              kind="new"
              label={t("compare.launcher.promptLabel")}
              placeholder={
                workspace
                  ? t("compare.launcher.promptPlaceholderWorkspace", {
                      count: slots.length,
                    })
                  : t("compare.launcher.promptPlaceholderScratch", {
                      count: slots.length,
                    })
              }
              submitLabel={t("compare.launcher.submit")}
              sending={pending}
              workspaceId={workspace?.id ?? null}
              imageSupport={anyImageSupport}
              draft={draft}
              update={(change) =>
                useDraftsStore.getState().update(draftId, change)
              }
              disabled={readyProviders.length === 0 || slots.length < 2}
              readOnly={pending}
              onSubmit={(next) => void handleSubmit(next)}
            />
            {error && (
              <div className="compare-launcher-error" role="alert">
                {error}
              </div>
            )}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}
