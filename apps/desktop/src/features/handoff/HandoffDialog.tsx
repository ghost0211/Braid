import type {
  ApprovalPolicy,
  Effort,
  HandoffPreview,
  HandoffWorktreeMode,
  Task,
} from "@braid/protocol-ts";
import { ArrowRight, Check, Copy, Download, RefreshCw } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Button, Dialog, toast } from "../../components/ui";
import { type Locale, type MessageKey, useI18n } from "../../i18n";
import { api } from "../../lib/ipc";
import { useTaskPinnedContext } from "../../stores/pinned-context";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  alignEffortForModel,
  approvalOptions,
  effortLabels,
  providerUnavailable,
  useProviderModels,
} from "../composer/options";
import { promptError } from "../composer/prompt";
import {
  parseRemoteProviderId,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import {
  buildHandoffMarkdownDocument,
  buildHandoffSummary,
  DEFAULT_HANDOFF_SELECTION,
  estimateTokens,
  formatTokenCount,
  getHandoffSectionMeta,
  type HandoffSectionKey,
  type HandoffSectionSelection,
  HIGH_TOKEN_BUDGET_THRESHOLD,
  sanitizeMarkdownFilename,
} from "./handoff-builder";
import "./handoff.css";

const COPY_FEEDBACK_MS = 1200;

const SECTION_LABEL_KEYS: Record<HandoffSectionKey, MessageKey> = {
  goal: "handoff.sections.goal",
  pinned: "handoff.sections.pinned",
  userConstraints: "handoff.sections.userConstraints",
  recentTurns: "handoff.sections.recentTurns",
  plan: "handoff.sections.plan",
  diff: "handoff.sections.diff",
  latestTestResult: "handoff.sections.latestTestResult",
  openIssues: "handoff.sections.openIssues",
  toolHistory: "handoff.sections.toolHistory",
};

export type HandoffDialogMode = "handoff" | "continue" | "quota";

export interface HandoffDialogProps {
  task: Task;
  mode?: HandoffDialogMode;
  initialTargetProvider?: string | null;
  initialNote?: string;
  onClose: () => void;
}

const PRESET_PORTABLE_SELECTION: Readonly<HandoffSectionSelection> = {
  ...DEFAULT_HANDOFF_SELECTION,
  goal: true,
  pinned: true,
  userConstraints: true,
  recentTurns: true,
  plan: true,
  diff: true,
  latestTestResult: true,
  openIssues: true,
  toolHistory: false,
};

// Matches trailing " · 续" / " · 转交" / " · Cont." suffixes to avoid stacking on chained continuations.
const DERIVED_TITLE_SUFFIX_RE =
  /(?:\s*\u00b7\s*(?:\u7eed|\u8f6c\u4ea4|Cont\.))+$/i;

function buildContinuationTitle(rawTitle: string, suffix: string): string {
  const trimmed = rawTitle.trim();
  const stripped = trimmed.replace(DERIVED_TITLE_SUFFIX_RE, "").trim();
  const base = stripped || trimmed;
  return `${base} ${suffix}`;
}

function applyInitialNote(
  summary: string,
  note: string,
  notesHeading: string,
  notesPlaceholder: string,
): string {
  const trimmedNote = note.trim();
  if (!trimmedNote) return summary;
  const placeholderBlock = `<!-- ${notesPlaceholder} -->`;
  if (summary.includes(placeholderBlock)) {
    return summary.replace(placeholderBlock, trimmedNote);
  }
  const headingLine = `## ${notesHeading}`;
  if (summary.includes(headingLine)) {
    const idx = summary.lastIndexOf(headingLine);
    const afterHeading = summary.slice(idx + headingLine.length);
    if (afterHeading.includes(trimmedNote)) return summary;
    const cleanedAfter = afterHeading.replace(/<!--[\s\S]*?-->/, "").trim();
    const head = summary.slice(0, idx + headingLine.length);
    return cleanedAfter
      ? `${head}\n\n${trimmedNote}\n\n${cleanedAfter}`
      : `${head}\n\n${trimmedNote}`;
  }
  if (summary.includes(trimmedNote)) return summary;
  return `${summary.trimEnd()}\n\n${headingLine}\n\n${trimmedNote}`;
}

function isActive(task: Task) {
  return (
    task.status === "running" ||
    task.status === "starting" ||
    task.status === "awaitingApproval"
  );
}

/** Previews, edits, exports, and sends the opening prompt to the receiving task. */
export function HandoffDialog({
  task,
  mode = "handoff",
  initialTargetProvider = null,
  initialNote,
  onClose,
}: HandoffDialogProps) {
  const { locale, t } = useI18n();
  const providers = useProvidersStore((state) => state.providers);
  const configs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find(({ id }) => id === task.workspaceId),
  );
  const pinnedItems = useTaskPinnedContext(task.id);
  const isScratch = isScratchWorkspace(task.workspaceId);
  const enabledHostIds = new Set(
    hosts.filter((host) => host.enabled).map((host) => host.id),
  );
  const sshHostId = isScratch
    ? null
    : (workspace?.sshHostId ?? parseRemoteProviderId(task.provider)?.hostId);
  const candidates = providers.filter(({ id, status }) => {
    if (configs[id]?.enabled === false) return false;
    if (isScratch) {
      const remote = parseRemoteProviderId(id);
      return remote
        ? status === "ready" && enabledHostIds.has(remote.hostId)
        : true;
    }
    return sshHostId
      ? status === "ready" && id.startsWith(`ssh:${sshHostId}:`)
      : !id.startsWith("ssh:");
  });
  const ready = candidates.filter(({ status }) => status === "ready");
  const sourceProviderName =
    providers.find(({ id }) => id === task.provider)?.displayName ||
    task.provider;
  const effectiveNote = useMemo(() => {
    if (initialNote !== undefined) return initialNote;
    if (mode === "continue") return t("conversation.continuation.defaultNote");
    if (mode === "quota") return t("conversation.quotaHandoff.defaultNote");
    return "";
  }, [initialNote, mode, t]);
  const [providerId, setProviderId] = useState(
    () => initialTargetProvider ?? (mode === "continue" ? task.provider : ""),
  );
  const provider =
    ready.find(({ id }) => id === providerId) ??
    (mode === "continue"
      ? ready.find(({ id }) => id === task.provider)
      : ready.find(({ id }) => id !== task.provider)) ??
    ready[0];
  const { models, allModels, failed } = useProviderModels(provider?.id);
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState<Effort | null>(null);
  const [policy, setPolicy] = useState<ApprovalPolicy>(task.approvalPolicy);
  const [worktreeMode, setWorktreeMode] =
    useState<HandoffWorktreeMode>("reuse");
  const [preview, setPreview] = useState<HandoffPreview>();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [selection, setSelection] = useState<HandoffSectionSelection>(() => ({
    ...(mode === "handoff"
      ? DEFAULT_HANDOFF_SELECTION
      : PRESET_PORTABLE_SELECTION),
  }));
  const [isManuallyEdited, setIsManuallyEdited] = useState(false);
  const isManuallyEditedRef = useRef(false);
  const [copiedDoc, setCopiedDoc] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const selectionRef = useRef(selection);
  const pinnedRef = useRef(pinnedItems);
  const localeRef = useRef(locale);
  const noteRef = useRef(effectiveNote);
  const modeRef = useRef(mode);
  const taskTitleRef = useRef(task.title);
  const tRef = useRef(t);
  selectionRef.current = selection;
  pinnedRef.current = pinnedItems;
  localeRef.current = locale;
  noteRef.current = effectiveNote;
  modeRef.current = mode;
  taskTitleRef.current = task.title;
  tRef.current = t;

  const assembleSummary = (
    targetPreview: HandoffPreview,
    targetPinned: typeof pinnedItems,
    targetSelection: HandoffSectionSelection,
    targetLocale: Locale,
    targetNote: string,
  ) => {
    const raw = buildHandoffSummary(
      targetPreview,
      targetPinned,
      targetSelection,
      targetLocale,
    );
    return applyInitialNote(
      raw,
      targetNote,
      t("handoff.builder.notesHeading"),
      t("handoff.builder.notesPlaceholder"),
    );
  };

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  useEffect(() => {
    let active = true;
    void api.taskHandoffPreview(task.id).then(
      (next) => {
        if (!active) return;
        setPreview(next);
        const defaultTitle =
          modeRef.current === "continue"
            ? buildContinuationTitle(
                taskTitleRef.current,
                tRef.current("conversation.continuation.titleSuffix"),
              )
            : next.title;
        setTitle((current) =>
          refresh === 0 ? defaultTitle : current || defaultTitle,
        );
        if (!next.canCreateWorktree) setWorktreeMode("reuse");
        const built = applyInitialNote(
          buildHandoffSummary(
            next,
            pinnedRef.current,
            selectionRef.current,
            localeRef.current,
          ),
          noteRef.current,
          tRef.current("handoff.builder.notesHeading"),
          tRef.current("handoff.builder.notesPlaceholder"),
        );
        setSummary(built);
        isManuallyEditedRef.current = false;
        setIsManuallyEdited(false);
        setLoading(false);
      },
      (err: unknown) => {
        if (!active) return;
        setError(promptError(err));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [task.id, refresh]);

  // Keep auto-assembled summary synchronized if pinned items or locale change before manual edits.
  // Check `isManuallyEditedRef` synchronously so a passive effect flushed right after a user edit
  // cannot overwrite the freshly edited summary with a stale `isManuallyEdited === false` closure.
  useEffect(() => {
    if (!preview || isManuallyEdited || isManuallyEditedRef.current) return;
    const nextSummary = applyInitialNote(
      buildHandoffSummary(preview, pinnedItems, selection, locale),
      effectiveNote,
      t("handoff.builder.notesHeading"),
      t("handoff.builder.notesPlaceholder"),
    );
    setSummary((current) => (current === nextSummary ? current : nextSummary));
  }, [
    preview,
    pinnedItems,
    selection,
    locale,
    isManuallyEdited,
    effectiveNote,
    t,
  ]);

  const sectionMeta = useMemo(() => {
    if (!preview) return [];
    const all = getHandoffSectionMeta(preview.sections, pinnedItems, locale);
    return preview.sections
      ? all
      : all.filter((entry) => entry.key === "pinned");
  }, [preview, pinnedItems, locale]);

  const showSections = Boolean(
    preview && (preview.sections || pinnedItems.length > 0),
  );
  const estimatedTokens = useMemo(() => estimateTokens(summary), [summary]);
  const isHighBudget = estimatedTokens >= HIGH_TOKEN_BUDGET_THRESHOLD;

  const model =
    models.find(({ id }) => id === modelId) ??
    models.find(({ isDefault }) => isDefault) ??
    models[0];
  const activeEffort =
    effort && model?.efforts.includes(effort) ? effort : null;
  const blocked = isActive(task);
  const allModelsDisabled = allModels.length > 0 && models.length === 0;
  const busy = loading || pending;
  const canExport = !loading && Boolean(summary.trim());
  const canSubmit =
    !busy &&
    !blocked &&
    preview &&
    provider &&
    summary.trim() &&
    !allModelsDisabled;

  function toggleSection(key: HandoffSectionKey) {
    setSelection((current) => ({ ...current, [key]: !current[key] }));
  }

  function handleSummaryChange(nextValue: string) {
    setSummary(nextValue);
    if (!preview) return;
    const autoBuilt = assembleSummary(
      preview,
      pinnedItems,
      selection,
      locale,
      effectiveNote,
    );
    const manual = nextValue !== autoBuilt;
    isManuallyEditedRef.current = manual;
    setIsManuallyEdited(manual);
  }

  function rebuildFromSelection() {
    if (!preview) return;
    setSummary(
      assembleSummary(preview, pinnedItems, selection, locale, effectiveNote),
    );
    isManuallyEditedRef.current = false;
    setIsManuallyEdited(false);
  }

  async function handleCopyMarkdown() {
    if (!canExport) return;
    const doc = buildHandoffMarkdownDocument({
      taskTitle: task.title,
      targetTitle: title,
      providerName: provider?.displayName,
      summary,
      locale,
    });
    try {
      await navigator.clipboard.writeText(doc);
      toast(t("handoff.export.copiedMarkdown"));
      setCopiedDoc(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(
        () => setCopiedDoc(false),
        COPY_FEEDBACK_MS,
      );
    } catch {
      toast(t("common.copyFailed"), "error");
    }
  }

  function handleSaveMarkdown() {
    if (!canExport) return;
    const doc = buildHandoffMarkdownDocument({
      taskTitle: task.title,
      targetTitle: title,
      providerName: provider?.displayName,
      summary,
      locale,
    });
    const blob = new Blob([doc], { type: "text/markdown;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = sanitizeMarkdownFilename(title || task.title);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast(t("handoff.export.savedMarkdown"));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !provider || submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const child = await api.taskHandoff({
        sourceTaskId: task.id,
        targetProvider: provider.id,
        title,
        model: model?.id,
        effort: activeEffort,
        approvalPolicy: policy,
        worktreeMode,
        handoffPrompt: summary,
      });
      useTasksStore.getState().upsert(child);
      useUiStore.getState().selectTask(child.id);
      onClose();
    } catch (err) {
      setError(promptError(err));
      setPending(false);
      submitting.current = false;
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <Dialog.Content className="handoff-dialog">
        <Dialog.Title>
          {mode === "continue"
            ? t("conversation.continuation.dialogTitle")
            : mode === "quota"
              ? t("conversation.quotaHandoff.dialogTitle")
              : t("handoff.title")}
        </Dialog.Title>
        <Dialog.Description>
          {mode === "continue"
            ? t("conversation.continuation.dialogDesc", { title: task.title })
            : t("handoff.desc", { title: task.title })}
        </Dialog.Description>
        {mode !== "handoff" && (
          <div className="handoff-mode-banner" data-mode={mode} role="status">
            {mode === "continue"
              ? t("conversation.continuation.dialogBanner")
              : t("conversation.quotaHandoff.dialogBanner", {
                  provider: sourceProviderName,
                })}
          </div>
        )}

        <form className="handoff-form" onSubmit={(event) => void submit(event)}>
          <div className="handoff-options">
            <label>
              <span>{t("handoff.targetProvider")}</span>
              <select
                value={provider?.id ?? ""}
                disabled={pending}
                onChange={(event) => {
                  setProviderId(event.target.value);
                  setModelId("");
                  setEffort(null);
                }}
              >
                {!provider && (
                  <option value="">{t("handoff.noAvailableProvider")}</option>
                )}
                {candidates.map((item) => (
                  <option
                    key={item.id}
                    value={item.id}
                    disabled={item.status !== "ready"}
                  >
                    {item.displayName}
                    {item.status !== "ready"
                      ? ` · ${providerUnavailable(item)}`
                      : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("composer.modelPicker.model")}</span>
              <select
                value={model?.id ?? ""}
                disabled={pending || models.length === 0}
                onChange={(event) => {
                  const next = models.find(
                    ({ id }) => id === event.target.value,
                  );
                  setModelId(event.target.value);
                  setEffort(alignEffortForModel(activeEffort, next));
                }}
              >
                {!model && (
                  <option value="">
                    {allModelsDisabled
                      ? t("composer.modelPicker.allDisabled")
                      : t("handoff.providerDefaultModel")}
                  </option>
                )}
                {models.map(({ id, displayName }) => (
                  <option key={id} value={id}>
                    {displayName}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("composer.modelPicker.effortAria")}</span>
              <select
                value={activeEffort ?? ""}
                disabled={pending || !model?.efforts.length}
                onChange={(event) =>
                  setEffort((event.target.value as Effort) || null)
                }
              >
                <option value="">{t("common.default")}</option>
                {model?.efforts.map((value) => (
                  <option key={value} value={value}>
                    {effortLabels[value]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("handoff.approvalPolicy")}</span>
              <select
                value={policy}
                disabled={pending}
                onChange={(event) =>
                  setPolicy(event.target.value as ApprovalPolicy)
                }
              >
                {approvalOptions.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {failed && (
            <p className="handoff-hint">{t("handoff.modelsUnavailable")}</p>
          )}
          {allModelsDisabled && (
            <p className="handoff-hint">{t("handoff.allModelsDisabled")}</p>
          )}

          <div className="handoff-options handoff-options-wide">
            <label>
              <span>{t("handoff.newTaskTitle")}</span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                disabled={(loading && !preview) || pending}
              />
            </label>
            {!isScratchWorkspace(task.workspaceId) && preview && (
              <label>
                <span>{t("conversation.header.workingDir")}</span>
                <select
                  value={worktreeMode}
                  disabled={pending || !preview.canCreateWorktree}
                  onChange={(event) =>
                    setWorktreeMode(event.target.value as HandoffWorktreeMode)
                  }
                >
                  <option value="reuse">
                    {preview.hasWorktree
                      ? t("handoff.worktreeReuse")
                      : t("handoff.dirReuse")}
                  </option>
                  {preview.canCreateWorktree && (
                    <option value="newWorktree">
                      {t("handoff.newWorktree")}
                    </option>
                  )}
                </select>
              </label>
            )}
          </div>
          {worktreeMode === "newWorktree" && (
            <p className="handoff-hint">{t("handoff.newWorktreeHint")}</p>
          )}

          {showSections && (
            <fieldset
              className="handoff-sections"
              aria-label={t("handoff.sections.ariaLabel")}
            >
              <legend className="handoff-sections-title">
                {t("handoff.sections.title")}
              </legend>
              <div className="handoff-sections-grid">
                {sectionMeta.map((meta) => {
                  const checked = meta.available && selection[meta.key];
                  return (
                    <label
                      key={meta.key}
                      className="handoff-section-item"
                      data-disabled={!meta.available || undefined}
                      data-checked={checked || undefined}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy || !meta.available}
                        onChange={() => toggleSection(meta.key)}
                      />
                      <span className="handoff-section-name">
                        {t(SECTION_LABEL_KEYS[meta.key])}
                      </span>
                      {meta.count !== undefined && (
                        <span className="handoff-section-badge">
                          {meta.count}
                        </span>
                      )}
                      <span className="handoff-section-meta">
                        {meta.available
                          ? t("handoff.tokens.sectionEstimate", {
                              tokens: formatTokenCount(
                                meta.estimatedTokens,
                                locale,
                              ),
                            })
                          : t("handoff.sections.empty")}
                      </span>
                    </label>
                  );
                })}
              </div>
              {isManuallyEdited && (
                <div role="status" className="handoff-manual-banner">
                  <span>{t("handoff.manualEdit.notice")}</span>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={rebuildFromSelection}
                  >
                    {t("handoff.manualEdit.rebuild")}
                  </Button>
                </div>
              )}
            </fieldset>
          )}

          <div className="handoff-summary-label">
            <div className="handoff-summary-heading">
              <label htmlFor="handoff-summary">
                {t("handoff.summaryLabel")}
              </label>
              <span
                className="handoff-token-budget"
                data-high={isHighBudget || undefined}
                title={isHighBudget ? t("handoff.tokens.highHint") : undefined}
              >
                {t("handoff.tokens.estimate", {
                  tokens: formatTokenCount(estimatedTokens, locale),
                })}
              </span>
            </div>
            <Button
              type="button"
              disabled={busy}
              onClick={() => {
                setLoading(true);
                setError("");
                setRefresh((value) => value + 1);
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {t("handoff.regenerate")}
            </Button>
          </div>
          <textarea
            id="handoff-summary"
            value={summary}
            disabled={busy}
            onChange={(event) => handleSummaryChange(event.target.value)}
            placeholder={
              loading
                ? t("handoff.generating")
                : t("handoff.summaryPlaceholder")
            }
            rows={10}
          />
          {loading && (
            <div role="status" className="handoff-hint">
              {t("handoff.generating")}
            </div>
          )}
          {blocked && (
            <div role="status" className="handoff-hint">
              {t("handoff.stopFirst")}
            </div>
          )}
          {error && (
            <div role="alert" className="handoff-error">
              {error}
            </div>
          )}
          <div className="dialog-actions handoff-footer">
            <div className="handoff-export-actions">
              <Button
                type="button"
                variant="ghost"
                disabled={!canExport}
                onClick={() => void handleCopyMarkdown()}
              >
                {copiedDoc ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
                {t("handoff.export.copyMarkdown")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={!canExport}
                onClick={handleSaveMarkdown}
              >
                <Download size={13} aria-hidden="true" />
                {t("handoff.export.saveMarkdown")}
              </Button>
            </div>
            <div className="handoff-submit-actions">
              <Button type="button" disabled={pending} onClick={onClose}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={!canSubmit}>
                {pending
                  ? t("handoff.submitting")
                  : mode === "continue"
                    ? t("conversation.continuation.dialogSubmit")
                    : mode === "quota"
                      ? t("conversation.quotaHandoff.dialogSubmit")
                      : t("handoff.submit")}
                <ArrowRight size={14} aria-hidden="true" />
              </Button>
            </div>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
