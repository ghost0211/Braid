import type {
  ApprovalPolicy,
  Effort,
  HandoffPreview,
  HandoffWorktreeMode,
  Task,
} from "@braid/protocol-ts";
import { ArrowRight, RefreshCw } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button, Dialog } from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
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
import "./handoff.css";

function isActive(task: Task) {
  return (
    task.status === "running" ||
    task.status === "starting" ||
    task.status === "awaitingApproval"
  );
}

/** Previews, edits and sends the first prompt to the receiving task. */
export function HandoffDialog({
  task,
  onClose,
}: {
  task: Task;
  onClose: () => void;
}) {
  const t = useT();
  const providers = useProvidersStore((state) => state.providers);
  const configs = useProviderConfigsStore((state) => state.configs);
  const hosts = useSshHostsStore((state) => state.hosts);
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find(({ id }) => id === task.workspaceId),
  );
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
  const [providerId, setProviderId] = useState("");
  const provider =
    ready.find(({ id }) => id === providerId) ??
    ready.find(({ id }) => id !== task.provider) ??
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
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    let active = true;
    void api.taskHandoffPreview(task.id).then(
      (next) => {
        if (!active) return;
        setPreview(next);
        setTitle((current) =>
          refresh === 0 ? next.title : current || next.title,
        );
        if (!next.canCreateWorktree) setWorktreeMode("reuse");
        setSummary(next.summary);
        setLoading(false);
      },
      (error: unknown) => {
        if (!active) return;
        setError(promptError(error));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [task.id, refresh]);

  const model =
    models.find(({ id }) => id === modelId) ??
    models.find(({ isDefault }) => isDefault) ??
    models[0];
  const activeEffort =
    effort && model?.efforts.includes(effort) ? effort : null;
  const blocked = isActive(task);
  const allModelsDisabled = allModels.length > 0 && models.length === 0;
  const busy = loading || pending;
  const canSubmit =
    !busy &&
    !blocked &&
    preview &&
    provider &&
    summary.trim() &&
    !allModelsDisabled;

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
    } catch (error) {
      setError(promptError(error));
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
        <Dialog.Title>{t("handoff.title")}</Dialog.Title>
        <Dialog.Description>
          {t("handoff.desc", { title: task.title })}
        </Dialog.Description>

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

          <div className="handoff-summary-label">
            <label htmlFor="handoff-summary">{t("handoff.summaryLabel")}</label>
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
            onChange={(event) => setSummary(event.target.value)}
            placeholder={
              loading
                ? t("handoff.generating")
                : t("handoff.summaryPlaceholder")
            }
            rows={11}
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
          <div className="dialog-actions">
            <Button type="button" disabled={pending} onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={!canSubmit}>
              {pending ? t("handoff.submitting") : t("handoff.submit")}
              <ArrowRight size={14} aria-hidden="true" />
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
