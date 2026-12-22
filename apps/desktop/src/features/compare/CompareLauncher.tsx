import type {
  ApprovalPolicy,
  Effort,
  ModelInfo,
  ProviderId,
  ProviderInfo,
} from "@braid/protocol-ts";
import {
  Check,
  Columns2,
  Folder,
  FolderPlus,
  Info,
  Layers,
  MessageSquare,
  Plus,
  Search,
  Server,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { addWorkspace, reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  DropdownMenu,
  IconButton,
  Input,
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
  label: string | null;
}

const DEFAULT_MODEL_VALUE = "__default__";
const DEFAULT_EFFORT_VALUE = "__default__";
const MAX_CANDIDATES = 8;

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
            label: null,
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
            label: null,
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
      label: null,
    },
    {
      key: nextSlotKey(),
      provider: second.id,
      model: null,
      effort: defaultEffort,
      label: null,
    },
  ];
}

/** Form for launching a new 2..=8 candidate multi-agent comparison. */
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
  const [batchOpen, setBatchOpen] = useState(false);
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
    if (slots.length >= MAX_CANDIDATES || readyProviders.length === 0) return;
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
        label: null,
      },
    ]);
  }

  function handleBatchAppend(
    provider: ProviderId,
    models: readonly ModelInfo[],
  ) {
    setSlots((prev) => {
      const capacity = Math.max(0, MAX_CANDIDATES - prev.length);
      if (capacity === 0) return prev;
      const appended = models.slice(0, capacity).map((model) => ({
        key: nextSlotKey(),
        provider,
        model: model.id,
        effort: alignEffortForModel(settings.defaultEffort, model),
        label: model.displayName,
      }));
      return [...prev, ...appended];
    });
  }

  async function handleSubmit(nextDraft: PromptDraft) {
    if (creatingRef.current || slots.length < 2) return;
    const liveDraft = useDraftsStore.getState().drafts[draftId] ?? nextDraft;
    if (buildPrompt(liveDraft).length === 0) return;
    creatingRef.current = true;
    setPending(true);
    setError("");
    let prepared = liveDraft;
    try {
      prepared = await prepareDraftForSshHost(liveDraft, sshHostId, {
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
          label: slot.label,
        })),
      });
      useDraftsStore.getState().clear(draftId, liveDraft);
      selectComparison(comparison.id);
    } catch (failure) {
      if (prepared !== liveDraft) {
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
              <div className="compare-launcher-candidate-actions">
                <Button
                  variant="ghost"
                  disabled={
                    pending ||
                    slots.length >= MAX_CANDIDATES ||
                    readyProviders.length === 0
                  }
                  onClick={() => setBatchOpen(true)}
                >
                  <Layers size={14} aria-hidden="true" />
                  <span>{t("compare.launcher.batchSelect")}</span>
                </Button>
                <Button
                  variant="ghost"
                  disabled={
                    pending ||
                    slots.length >= MAX_CANDIDATES ||
                    readyProviders.length === 0
                  }
                  onClick={handleAddCandidate}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>{t("compare.launcher.addCandidate")}</span>
                </Button>
              </div>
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
              update={(change) => {
                if (creatingRef.current) return;
                useDraftsStore.getState().update(draftId, change);
              }}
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

      <BatchModelDialog
        open={batchOpen}
        onOpenChange={(open) => {
          if (!pending) setBatchOpen(open);
        }}
        readyProviders={readyProviders}
        initialProviderId={
          slots[0]?.provider ?? readyProviders[0]?.id ?? "mock"
        }
        remainingSlots={MAX_CANDIDATES - slots.length}
        onAppend={handleBatchAppend}
      />
    </div>
  );
}

interface BatchModelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  readyProviders: readonly ProviderInfo[];
  initialProviderId: ProviderId;
  remainingSlots: number;
  onAppend: (provider: ProviderId, models: readonly ModelInfo[]) => void;
}

function BatchModelDialog({
  open,
  onOpenChange,
  readyProviders,
  initialProviderId,
  remainingSlots,
  onAppend,
}: BatchModelDialogProps) {
  const t = useT();
  const [providerId, setProviderId] = useState<ProviderId>(initialProviderId);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [query, setQuery] = useState("");
  const { models } = useProviderModels(providerId);
  const loading = useProvidersStore((state) =>
    Boolean(state.loadingModels[providerId]),
  );

  useEffect(() => {
    if (!open) return;
    setProviderId(initialProviderId);
    setSelectedIds(new Set());
    setQuery("");
  }, [open, initialProviderId]);

  const providerOptions = useMemo(
    () =>
      readyProviders.map((provider) => ({
        value: provider.id,
        label: providerLabel(provider),
      })),
    [readyProviders],
  );

  const filteredModels = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    if (!keyword) return models;
    return models.filter(
      (model) =>
        model.displayName.toLocaleLowerCase().includes(keyword) ||
        model.id.toLocaleLowerCase().includes(keyword),
    );
  }, [models, query]);

  const capacity = Math.max(0, remainingSlots);
  const selectedModels = useMemo(
    () => models.filter((model) => selectedIds.has(model.id)),
    [models, selectedIds],
  );

  function toggleModel(modelId: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(modelId)) {
        next.delete(modelId);
      } else if (next.size < capacity) {
        next.add(modelId);
      }
      return next;
    });
  }

  function handleConfirm() {
    if (selectedModels.length === 0 || capacity === 0) return;
    onAppend(providerId, selectedModels.slice(0, capacity));
    onOpenChange(false);
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
      }}
    >
      <Dialog.Content size="md">
        <Dialog.Title className="ui-dialog-title">
          {t("compare.launcher.batchDialogTitle")}
        </Dialog.Title>
        <Dialog.Description className="ui-dialog-description">
          {t("compare.launcher.batchDialogDesc")}
        </Dialog.Description>

        <div className="compare-batch-dialog">
          <div className="compare-dialog-field">
            <span className="compare-dialog-field-label">
              {t("compare.launcher.batchProviderLabel")}
            </span>
            <Select
              label={t("compare.launcher.batchProviderLabel")}
              value={providerId}
              disabled={readyProviders.length === 0}
              options={providerOptions}
              onValueChange={(nextProvider) => {
                setProviderId(nextProvider);
                setSelectedIds(new Set());
                setQuery("");
              }}
            />
          </div>

          <div className="compare-batch-search">
            <Search size={14} aria-hidden="true" />
            <Input
              aria-label={t("compare.launcher.batchSearchLabel")}
              placeholder={t("compare.launcher.batchSearchPlaceholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          <div className="compare-batch-status">
            <span>
              {capacity === 0
                ? t("compare.launcher.batchFull")
                : t("compare.launcher.batchRemaining", { count: capacity })}
            </span>
            <span>
              {t("compare.launcher.batchSelected", {
                count: selectedModels.length,
              })}
            </span>
          </div>

          <fieldset
            className="compare-batch-model-list"
            aria-label={t("compare.launcher.batchProviderLabel")}
          >
            {loading && filteredModels.length === 0 ? (
              <div className="compare-batch-empty" role="status">
                {t("compare.launcher.batchLoadingModels")}
              </div>
            ) : filteredModels.length === 0 ? (
              <div className="compare-batch-empty" role="status">
                {t("compare.launcher.batchNoModels")}
              </div>
            ) : (
              filteredModels.map((model) => {
                const checked = selectedIds.has(model.id);
                const atCapacity =
                  !checked && selectedModels.length >= capacity;
                return (
                  <label
                    key={model.id}
                    className="compare-batch-model-row"
                    data-selected={checked || undefined}
                  >
                    <input
                      type="checkbox"
                      aria-label={model.displayName}
                      checked={checked}
                      disabled={capacity === 0 || atCapacity}
                      onChange={() => toggleModel(model.id)}
                    />
                    <span className="compare-batch-model-copy">
                      <span className="compare-batch-model-name">
                        {model.displayName}
                      </span>
                      <span className="compare-batch-model-id">{model.id}</span>
                    </span>
                  </label>
                );
              })
            )}
          </fieldset>
        </div>

        <DialogFooter>
          <Button
            variant="ghost"
            disabled={selectedModels.length === 0}
            onClick={() => setSelectedIds(new Set())}
          >
            {t("compare.launcher.batchClearSelection")}
          </Button>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={selectedModels.length === 0 || capacity === 0}
            onClick={handleConfirm}
          >
            {t("compare.launcher.batchConfirm", {
              count: selectedModels.length,
            })}
          </Button>
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>
  );
}
