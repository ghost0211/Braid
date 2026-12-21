import type {
  Effort,
  IndependentReviewScope,
  ProviderConfig,
  ProviderInfo,
  SshHostConfig,
  Task,
  Workspace,
} from "@braid/protocol-ts";
import { ShieldCheck } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogFooter,
  Input,
  Select,
  Textarea,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { isScratchWorkspace } from "../../stores/workspaces";
import {
  alignEffortForModel,
  effortLabels,
  useProviderModels,
} from "../composer/options";
import { promptError } from "../composer/prompt";
import {
  parseRemoteProviderId,
  useProviderConfigsStore,
} from "../settings/provider-meta";
import "./independent-review.css";

const SENTINEL_DEFAULT = "__default__";

function isCodexId(id: string): boolean {
  return id === "codex" || id.endsWith(":codex");
}

/**
 * Returns same-host, enabled, ready providers ordered with same-host Codex first,
 * followed by other agents different from the source task provider.
 */
export function getReadyReviewProviders(
  task: Task,
  workspace: Workspace | undefined,
  providers: readonly ProviderInfo[],
  configs: Readonly<Record<string, ProviderConfig>>,
  hosts: readonly SshHostConfig[],
): ProviderInfo[] {
  if (isScratchWorkspace(task.workspaceId)) return [];
  const sourceHost =
    workspace?.sshHostId ??
    parseRemoteProviderId(task.provider)?.hostId ??
    null;
  const enabledHosts = new Set(
    hosts.filter((host) => host.enabled).map((host) => host.id),
  );

  const ready = providers.filter((provider) => {
    if (provider.status !== "ready") return false;
    if (configs[provider.id]?.enabled === false) return false;
    const remote = parseRemoteProviderId(provider.id);
    if (sourceHost) {
      return remote?.hostId === sourceHost && enabledHosts.has(sourceHost);
    }
    return remote === null;
  });

  return [...ready].sort((a, b) => {
    const aCodex = isCodexId(a.id) ? 0 : 1;
    const bCodex = isCodexId(b.id) ? 0 : 1;
    if (aCodex !== bCodex) return aCodex - bCodex;

    const aMock = a.id === "mock" ? 1 : 0;
    const bMock = b.id === "mock" ? 1 : 0;
    if (aMock !== bMock) return aMock - bMock;

    const aSame = a.id === task.provider ? 1 : 0;
    const bSame = b.id === task.provider ? 1 : 0;
    if (aSame !== bSame) return aSame - bSame;

    return a.displayName.localeCompare(b.displayName);
  });
}

/** Dialog to configure and launch a detached independent code review session. */
export function IndependentReviewDialog({
  task,
  workspace,
  isNonGit,
  onClose,
}: {
  task: Task;
  workspace: Workspace | undefined;
  isNonGit: boolean;
  onClose: () => void;
}) {
  const tr = useT();
  const providers = useProvidersStore((s) => s.providers);
  const configs = useProviderConfigsStore((s) => s.configs);
  const hosts = useSshHostsStore((s) => s.hosts);

  const readyProviders = useMemo(
    () => getReadyReviewProviders(task, workspace, providers, configs, hosts),
    [task, workspace, providers, configs, hosts],
  );

  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    () => readyProviders[0]?.id ?? "",
  );

  useEffect(() => {
    if (
      readyProviders.length > 0 &&
      !readyProviders.some((p) => p.id === selectedProviderId)
    ) {
      setSelectedProviderId(readyProviders[0].id);
    }
  }, [readyProviders, selectedProviderId]);

  const activeProvider =
    readyProviders.find((p) => p.id === selectedProviderId) ??
    readyProviders[0];

  const { models } = useProviderModels(activeProvider?.id);
  const [modelValue, setModelValue] = useState<string>(SENTINEL_DEFAULT);
  const [effortValue, setEffortValue] = useState<string>(SENTINEL_DEFAULT);
  const [scope, setScope] = useState<IndependentReviewScope>("uncommitted");
  const [baseBranch, setBaseBranch] = useState<string>(
    task.worktree?.baseBranch || "main",
  );
  const [focusNote, setFocusNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const submittingRef = useRef(false);

  // Suggest workspace default branch when switching to baseBranch scope on Git workspaces.
  useEffect(() => {
    if (isNonGit || !workspace || task.worktree?.baseBranch) return;
    let active = true;
    void api
      .workspaceGitBranches(workspace.id)
      .then((list) => {
        if (!active) return;
        const suggested =
          list.branches.find((b) => b === "main" || b === "master") ??
          list.current;
        if (suggested) {
          setBaseBranch((prev) => (prev === "main" ? suggested : prev));
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [isNonGit, workspace, task.worktree?.baseBranch]);

  const selectedModel = useMemo(() => {
    if (modelValue !== SENTINEL_DEFAULT) {
      return models.find((m) => m.id === modelValue);
    }
    return models.find((m) => m.isDefault) ?? models[0];
  }, [models, modelValue]);

  const effectiveEffort: Effort | null =
    effortValue !== SENTINEL_DEFAULT &&
    selectedModel?.efforts.includes(effortValue as Effort)
      ? (effortValue as Effort)
      : null;

  const providerOptions = useMemo(
    () =>
      readyProviders.map((provider) => ({
        value: provider.id,
        label: provider.displayName,
      })),
    [readyProviders],
  );

  const modelOptions = useMemo(
    () => [
      {
        value: SENTINEL_DEFAULT,
        label: tr("changes.independentReview.modelDefault"),
      },
      ...models.map((m) => ({ value: m.id, label: m.displayName })),
    ],
    [models, tr],
  );

  const effortOptions = useMemo(
    () => [
      {
        value: SENTINEL_DEFAULT,
        label: tr("changes.independentReview.effortDefault"),
      },
      ...(selectedModel?.efforts ?? []).map((effort) => ({
        value: effort,
        label: effortLabels[effort],
      })),
    ],
    [selectedModel, tr],
  );

  const scopeOptions = useMemo(() => {
    const list: { value: IndependentReviewScope; label: string }[] = [
      {
        value: "uncommitted",
        label: tr("changes.independentReview.scopeUncommitted"),
      },
    ];
    if (!isNonGit) {
      list.push({
        value: "baseBranch",
        label: tr("changes.independentReview.scopeBaseBranch"),
      });
    }
    return list;
  }, [isNonGit, tr]);

  const canSubmit =
    !submitting &&
    Boolean(activeProvider) &&
    (scope !== "baseBranch" || baseBranch.trim().length > 0);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !activeProvider || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      const reviewTask = await api.taskStartIndependentReview({
        sourceTaskId: task.id,
        reviewerProvider: activeProvider.id,
        model: modelValue === SENTINEL_DEFAULT ? null : modelValue,
        effort: effectiveEffort,
        scope,
        baseBranch: scope === "baseBranch" ? baseBranch.trim() || null : null,
        focusNote: focusNote.trim() || null,
      });
      useTasksStore.getState().upsert(reviewTask);
      useUiStore.getState().selectTask(reviewTask.id);
      useUiStore.getState().openRightPanel("changes");
      toast(
        tr("changes.independentReview.startedToast", {
          title: reviewTask.title,
        }),
      );
      onClose();
    } catch (err) {
      setError(promptError(err));
      setSubmitting(false);
      submittingRef.current = false;
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <Dialog.Content size="md">
        <Dialog.Title>
          {tr("changes.independentReview.dialogTitle")}
        </Dialog.Title>
        <Dialog.Description>
          {tr("changes.independentReview.dialogDesc", { title: task.title })}
        </Dialog.Description>

        <form
          className="independent-review-form"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <div className="independent-review-grid">
            <div className="independent-review-field">
              <label
                htmlFor="independent-review-provider"
                className="independent-review-field-label"
              >
                {tr("changes.independentReview.reviewerLabel")}
              </label>
              <Select
                id="independent-review-provider"
                label={tr("changes.independentReview.reviewerLabel")}
                placeholder={
                  readyProviders.length === 0
                    ? tr("changes.independentReview.noReviewerAvailable")
                    : tr("changes.independentReview.reviewerPlaceholder")
                }
                value={activeProvider?.id}
                disabled={submitting || readyProviders.length === 0}
                options={providerOptions}
                onValueChange={(next) => {
                  setSelectedProviderId(next);
                  setModelValue(SENTINEL_DEFAULT);
                  setEffortValue(SENTINEL_DEFAULT);
                }}
              />
            </div>

            <div className="independent-review-field">
              <label
                htmlFor="independent-review-scope"
                className="independent-review-field-label"
              >
                {tr("changes.independentReview.scopeLabel")}
              </label>
              <Select
                id="independent-review-scope"
                label={tr("changes.independentReview.scopeLabel")}
                value={scope}
                disabled={submitting}
                options={scopeOptions}
                onValueChange={(next) =>
                  setScope(next as IndependentReviewScope)
                }
              />
            </div>

            <div className="independent-review-field">
              <label
                htmlFor="independent-review-model"
                className="independent-review-field-label"
              >
                {tr("changes.independentReview.modelLabel")}
              </label>
              <Select
                id="independent-review-model"
                label={tr("changes.independentReview.modelLabel")}
                value={modelValue}
                disabled={submitting || !activeProvider}
                options={modelOptions}
                onValueChange={(next) => {
                  setModelValue(next);
                  const nextModel =
                    next === SENTINEL_DEFAULT
                      ? (models.find((m) => m.isDefault) ?? models[0])
                      : models.find((m) => m.id === next);
                  const aligned = alignEffortForModel(
                    effectiveEffort,
                    nextModel,
                  );
                  setEffortValue(aligned ?? SENTINEL_DEFAULT);
                }}
              />
            </div>

            <div className="independent-review-field">
              <label
                htmlFor="independent-review-effort"
                className="independent-review-field-label"
              >
                {tr("changes.independentReview.effortLabel")}
              </label>
              <Select
                id="independent-review-effort"
                label={tr("changes.independentReview.effortLabel")}
                value={effectiveEffort ?? SENTINEL_DEFAULT}
                disabled={
                  submitting ||
                  !selectedModel ||
                  selectedModel.efforts.length === 0
                }
                options={effortOptions}
                onValueChange={setEffortValue}
              />
            </div>
          </div>

          {scope === "baseBranch" && !isNonGit && (
            <div className="independent-review-field">
              <label
                htmlFor="independent-review-base-branch"
                className="independent-review-field-label"
              >
                {tr("changes.independentReview.baseBranchLabel")}
              </label>
              <Input
                id="independent-review-base-branch"
                value={baseBranch}
                disabled={submitting}
                placeholder={tr(
                  "changes.independentReview.baseBranchPlaceholder",
                )}
                onChange={(event) => setBaseBranch(event.target.value)}
              />
            </div>
          )}

          <div className="independent-review-field">
            <label
              htmlFor="independent-review-focus"
              className="independent-review-field-label"
            >
              {tr("changes.independentReview.focusLabel")}
            </label>
            <Textarea
              id="independent-review-focus"
              className="independent-review-textarea"
              value={focusNote}
              disabled={submitting}
              placeholder={tr("changes.independentReview.focusPlaceholder")}
              onChange={(event) => setFocusNote(event.target.value)}
            />
          </div>

          <p className="independent-review-hint">
            {tr("changes.independentReview.cwdHint", { cwd: task.cwd })}
          </p>

          {error && (
            <p className="independent-review-error" role="alert">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={onClose}
            >
              {tr("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit}>
              <ShieldCheck size={14} aria-hidden="true" />
              {submitting
                ? tr("changes.independentReview.submitting")
                : tr("changes.independentReview.submit")}
            </Button>
          </DialogFooter>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
