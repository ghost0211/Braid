import type { Task, WorkflowRun, WorkflowStageState } from "@braid/protocol-ts";
import {
  AlertCircle,
  ArrowDown,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  GitBranch,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Send,
  Trash2,
  Workflow,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  ProviderDot,
  ScrollArea,
  SecondarySidebar,
  Textarea,
  toast,
  WorkspaceHeader,
} from "../../components/ui";
import { formatElapsedCompact, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import { useWorkflowsStore } from "../../stores/workflows";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import { effortLabels, providerLabel } from "../composer/options";
import {
  effectiveStageStatus,
  getStageAdvanceState,
  getWorkflowTemplateDisplayName,
  groupStagesForDisplay,
} from "./templates";
import { WorkflowLauncher } from "./WorkflowLauncher";
import "./workflows.css";

function StageStatusBadge({
  status,
}: {
  status: WorkflowStageState["status"];
}) {
  const t = useT();
  const label =
    status === "running"
      ? t("workflows.stageStatus.running")
      : status === "completed"
        ? t("workflows.stageStatus.completed")
        : status === "failed"
          ? t("workflows.stageStatus.failed")
          : t("workflows.stageStatus.pending");

  return (
    <span className="workflow-status-pill" data-status={status}>
      {status === "running" ? (
        <Loader2 size={12} className="workflow-spin-icon" aria-hidden="true" />
      ) : status === "completed" ? (
        <CheckCircle2 size={12} aria-hidden="true" />
      ) : status === "failed" ? (
        <AlertCircle size={12} aria-hidden="true" />
      ) : (
        <Clock size={12} aria-hidden="true" />
      )}
      <span>{label}</span>
    </span>
  );
}

function RunStatusBadge({ status }: { status: WorkflowRun["status"] }) {
  const t = useT();
  const label =
    status === "completed"
      ? t("workflows.status.completed")
      : status === "failed"
        ? t("workflows.status.failed")
        : t("workflows.status.active");
  return (
    <span className="workflow-run-badge" data-status={status}>
      {label}
    </span>
  );
}

/** Left sidebar rendered when `view === "workflows"`, built on shared SecondarySidebar. */
export function WorkflowSidebar() {
  const t = useT();
  const workflows = useWorkflowsStore((state) => state.workflows);
  const removeWorkflow = useWorkflowsStore((state) => state.remove);
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const selectedWorkflowId = useUiStore((state) => state.selectedWorkflowId);
  const selectWorkflow = useUiStore((state) => state.selectWorkflow);

  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<WorkflowRun | null>(null);
  const [deleting, setDeleting] = useState(false);

  const tasksById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );
  const workspacesById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws])),
    [workspaces],
  );

  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    if (!keyword) return workflows;
    return workflows.filter(
      (item) =>
        item.title.toLocaleLowerCase().includes(keyword) ||
        item.goal.toLocaleLowerCase().includes(keyword) ||
        (item.templateName?.toLocaleLowerCase().includes(keyword) ?? false),
    );
  }, [workflows, query]);

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await removeWorkflow(deleteTarget.id);
      toast(t("workflows.detail.deletedToast"));
      setDeleteTarget(null);
    } catch (error) {
      reportError(error);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <SecondarySidebar
        id="braid-workflow-sidebar"
        className="workflows-sidebar"
        ariaLabel={t("workflows.sidebarAria")}
        title={t("workflows.title")}
        onTitleClick={() => selectWorkflow(null)}
        search={{
          query,
          onQueryChange: setQuery,
          toggleLabel: t("workflows.searchAria"),
          inputLabel: t("workflows.searchAria"),
          placeholder: t("workflows.searchPlaceholder"),
          clearLabel: t("common.clearSearch"),
        }}
        primaryAction={{
          label: t("workflows.new"),
          icon: <Plus size={15} aria-hidden="true" />,
          active: selectedWorkflowId === null,
          onClick: () => selectWorkflow(null),
        }}
        isEmpty={filtered.length === 0}
        emptyMessage={
          workflows.length === 0
            ? t("workflows.empty")
            : t("workflows.emptyFiltered")
        }
      >
        {filtered.map((item) => {
          const selected = item.id === selectedWorkflowId;
          const templateDisplayName = getWorkflowTemplateDisplayName(item, t);
          const doneCount = item.stages.filter(
            (st) => effectiveStageStatus(st, tasksById) === "completed",
          ).length;
          const workspaceName = isScratchWorkspace(item.workspaceId)
            ? t("workflows.detail.textOnlyShort")
            : (workspacesById.get(item.workspaceId)?.name ??
              t("workflows.detail.projectFallback"));

          return (
            <div
              key={item.id}
              className="workflow-sidebar-row"
              data-selected={selected || undefined}
            >
              <button
                type="button"
                className="workflow-sidebar-item"
                aria-current={selected ? "true" : undefined}
                onClick={() => selectWorkflow(item.id)}
              >
                <div className="workflow-sidebar-item-top">
                  <span
                    className="workflow-sidebar-item-title"
                    title={item.title}
                  >
                    {item.title}
                  </span>
                  <RunStatusBadge status={item.status} />
                </div>
                <div className="workflow-sidebar-item-meta">
                  <span>{templateDisplayName}</span>
                </div>
                <div className="workflow-sidebar-item-bottom">
                  <span>{workspaceName}</span>
                  <span>
                    {t("workflows.progress", {
                      done: doneCount,
                      total: item.stages.length,
                    })}
                  </span>
                </div>
              </button>
              <IconButton
                label={t("workflows.detail.deleteAria", { title: item.title })}
                className="workflow-sidebar-delete"
                onClick={() => setDeleteTarget(item)}
              >
                <Trash2 size={13} aria-hidden="true" />
              </IconButton>
            </div>
          );
        })}
      </SecondarySidebar>

      <Dialog.Root
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <Dialog.Content size="sm">
          <Dialog.Title className="ui-dialog-title">
            {t("workflows.detail.deleteDialogTitle")}
          </Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            {deleteTarget
              ? t("workflows.detail.deleteDialogBody", {
                  title: deleteTarget.title,
                })
              : ""}
          </Dialog.Description>
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {t("workflows.detail.deleteConfirm")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}

interface StageCardProps {
  run: WorkflowRun;
  stage: WorkflowStageState;
  stageNumber: number;
  tasksById: ReadonlyMap<string, Task>;
  providerName: string;
  projectCheckCommand: string | null;
  advancingStageId: string | null;
  checkingStageId: string | null;
  noteValue: string;
  onNoteChange: (value: string) => void;
  onOpenTask: (taskId: string) => void;
  onAdvance: (stageId: string) => void;
  onRunStageCheck: (stageId: string) => void;
}

function WorkflowStageCard({
  run,
  stage,
  stageNumber,
  tasksById,
  providerName,
  projectCheckCommand,
  advancingStageId,
  checkingStageId,
  noteValue,
  onNoteChange,
  onOpenTask,
  onAdvance,
  onRunStageCheck,
}: StageCardProps) {
  const t = useT();
  const [checkLogExpanded, setCheckLogExpanded] = useState(false);
  const status = effectiveStageStatus(stage, tasksById);
  const advanceState = getStageAdvanceState(run, stage, tasksById);
  const isAdvancing = advancingStageId === stage.spec.id;
  const isChecking = checkingStageId === stage.spec.id;
  const liveTask = stage.taskId ? tasksById.get(stage.taskId) : undefined;
  const worktreeBranch = liveTask?.worktree?.branch ?? null;
  const canRunStageCheck = Boolean(
    projectCheckCommand && stage.taskId && status === "completed",
  );
  const hasCheckResult =
    stage.checkPassed !== null && stage.checkPassed !== undefined;

  const durationText = useMemo(() => {
    if (!stage.startedAt) return null;
    if (stage.completedAt && stage.completedAt >= stage.startedAt) {
      return formatElapsedCompact(stage.startedAt, stage.completedAt);
    }
    return null;
  }, [stage.startedAt, stage.completedAt]);

  const depTitles = useMemo(
    () =>
      stage.spec.dependsOn.map(
        (depId) =>
          run.stages.find((item) => item.spec.id === depId)?.spec.title ??
          depId,
      ),
    [run.stages, stage.spec.dependsOn],
  );

  const actionButtonLabel =
    advanceState.action === "reReview"
      ? t("workflows.detail.reReviewBtn")
      : advanceState.action === "sendFeedback"
        ? t("workflows.detail.sendFeedbackBtn")
        : advanceState.action === "retry"
          ? t("workflows.detail.retryBtn")
          : t("workflows.detail.advanceBtn");

  const ActionIcon =
    advanceState.action === "reReview"
      ? RotateCw
      : advanceState.action === "sendFeedback"
        ? Send
        : advanceState.action === "retry"
          ? RotateCcw
          : Play;

  return (
    <article
      className="workflow-stage-card"
      data-status={status}
      data-testid={`workflow-stage-card-${stage.spec.id}`}
    >
      <div className="workflow-stage-card-head">
        <div className="workflow-stage-card-title-row">
          <span className="workflow-stage-step-index">{stageNumber}</span>
          <h3 className="workflow-stage-card-title">{stage.spec.title}</h3>
          {stage.runCount > 1 && (
            <span className="workflow-chip workflow-chip--accent">
              {t("workflows.detail.runCount", { count: stage.runCount })}
            </span>
          )}
        </div>
        <StageStatusBadge status={status} />
      </div>

      <div className="workflow-stage-card-agent">
        <span className="workflow-agent-pill">
          <ProviderDot provider={stage.spec.provider} />
          <span>{providerName}</span>
        </span>
        {stage.spec.model && (
          <span className="workflow-chip">{stage.spec.model}</span>
        )}
        {stage.spec.effort && (
          <span className="workflow-chip">
            {effortLabels[stage.spec.effort]}
          </span>
        )}
        {worktreeBranch ? (
          <span
            className="workflow-chip workflow-chip--worktree"
            data-testid={`workflow-stage-worktree-${stage.spec.id}`}
          >
            <GitBranch size={11} aria-hidden="true" />
            <span>
              {t("workflows.detail.worktreeBadge", { branch: worktreeBranch })}
            </span>
          </span>
        ) : stage.spec.useWorktree && !stage.taskId ? (
          <span className="workflow-chip workflow-chip--worktree">
            <GitBranch size={11} aria-hidden="true" />
            <span>{t("workflows.detail.worktreePlanned")}</span>
          </span>
        ) : null}
        {durationText && (
          <span className="workflow-stage-duration">{durationText}</span>
        )}
      </div>

      {depTitles.length > 0 && (
        <div className="workflow-stage-deps">
          {t("workflows.detail.dependsOn", { deps: depTitles.join(" + ") })}
        </div>
      )}

      {stage.error ? (
        <div className="workflow-stage-error" role="alert">
          {stage.error}
        </div>
      ) : stage.summaryExcerpt ? (
        <p className="workflow-stage-excerpt">{stage.summaryExcerpt}</p>
      ) : status === "running" ? (
        <p className="workflow-stage-hint">
          {t("workflows.detail.runningHint")}
        </p>
      ) : stage.taskId ? (
        <p className="workflow-stage-hint">{t("workflows.detail.noExcerpt")}</p>
      ) : (
        <p className="workflow-stage-hint">
          {t("workflows.detail.waitingUpstream")}
        </p>
      )}

      {hasCheckResult && (
        <div
          className="workflow-stage-check-box"
          data-passed={stage.checkPassed ? "true" : "false"}
          data-testid={`workflow-stage-check-result-${stage.spec.id}`}
        >
          <div className="workflow-stage-check-head">
            <span
              className="workflow-check-badge"
              data-passed={stage.checkPassed ? "true" : "false"}
              data-testid={`workflow-stage-check-badge-${stage.spec.id}`}
            >
              {stage.checkPassed ? (
                <CheckCircle2 size={12} aria-hidden="true" />
              ) : (
                <XCircle size={12} aria-hidden="true" />
              )}
              <span>
                {stage.checkPassed
                  ? t("workflows.detail.checkPassedBadge")
                  : t("workflows.detail.checkFailedBadge")}
              </span>
            </span>
            {stage.checkSummary && (
              <Button
                variant="ghost"
                aria-expanded={checkLogExpanded}
                onClick={() => setCheckLogExpanded((prev) => !prev)}
              >
                {checkLogExpanded ? (
                  <ChevronUp size={13} aria-hidden="true" />
                ) : (
                  <ChevronDown size={13} aria-hidden="true" />
                )}
                <span>
                  {checkLogExpanded
                    ? t("workflows.detail.checkLogHide")
                    : t("workflows.detail.checkLogShow")}
                </span>
              </Button>
            )}
          </div>
          {checkLogExpanded && stage.checkSummary && (
            <pre
              className="workflow-stage-check-log"
              data-testid={`workflow-stage-check-log-${stage.spec.id}`}
            >
              {stage.checkSummary}
            </pre>
          )}
        </div>
      )}

      {advanceState.action && advanceState.canRun && (
        <div className="workflow-stage-advance-box">
          <p className="workflow-stage-gate-hint">
            {t("workflows.detail.manualGateHint")}
          </p>
          <Textarea
            rows={2}
            value={noteValue}
            disabled={isAdvancing}
            aria-label={t("workflows.detail.noteAria", {
              stage: stage.spec.title,
            })}
            placeholder={t("workflows.detail.notePlaceholder")}
            onChange={(event) => onNoteChange(event.target.value)}
          />
        </div>
      )}

      <div className="workflow-stage-card-actions">
        {stage.taskId && (
          <Button
            variant="default"
            onClick={() => {
              if (stage.taskId) onOpenTask(stage.taskId);
            }}
          >
            <ExternalLink size={13} aria-hidden="true" />
            <span>{t("workflows.detail.openChat")}</span>
          </Button>
        )}

        {canRunStageCheck && (
          <Button
            variant="default"
            title={
              projectCheckCommand
                ? t("workflows.detail.checkCommandHint", {
                    command: projectCheckCommand,
                  })
                : undefined
            }
            disabled={checkingStageId !== null || advancingStageId !== null}
            onClick={() => onRunStageCheck(stage.spec.id)}
          >
            {isChecking ? (
              <Loader2
                size={13}
                className="workflow-spin-icon"
                aria-hidden="true"
              />
            ) : (
              <CheckCheck size={13} aria-hidden="true" />
            )}
            <span>
              {isChecking
                ? t("workflows.detail.runningCheck")
                : t("workflows.detail.runCheckBtn")}
            </span>
          </Button>
        )}

        {advanceState.action && (
          <Button
            variant={advanceState.canRun ? "primary" : "default"}
            disabled={
              !advanceState.canRun ||
              advancingStageId !== null ||
              checkingStageId !== null
            }
            onClick={() => onAdvance(stage.spec.id)}
          >
            <ActionIcon size={13} aria-hidden="true" />
            <span>
              {isAdvancing
                ? t("workflows.detail.advancing")
                : actionButtonLabel}
            </span>
          </Button>
        )}

        {advanceState.blockedByRunningUpstream && (
          <span className="workflow-stage-blocked-hint">
            {t("workflows.detail.upstreamRunningHint")}
          </span>
        )}
      </div>
    </article>
  );
}

/** Main workspace view for Cross-Agent Collaboration Workflows. */
export function WorkflowsView() {
  const t = useT();
  const workflows = useWorkflowsStore((state) => state.workflows);
  const loading = useWorkflowsStore((state) => state.loading);
  const loadWorkflows = useWorkflowsStore((state) => state.load);
  const advanceWorkflow = useWorkflowsStore((state) => state.advance);
  const runStageCheck = useWorkflowsStore((state) => state.runStageCheck);
  const removeWorkflow = useWorkflowsStore((state) => state.remove);
  const tasks = useTasksStore((state) => state.tasks);
  const providers = useProvidersStore((state) => state.providers);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const selectedWorkflowId = useUiStore((state) => state.selectedWorkflowId);
  const selectWorkflow = useUiStore((state) => state.selectWorkflow);
  const selectTask = useUiStore((state) => state.selectTask);

  const [advancingStageId, setAdvancingStageId] = useState<string | null>(null);
  const [checkingStageId, setCheckingStageId] = useState<string | null>(null);
  const [projectCheckCommand, setProjectCheckCommand] = useState<string | null>(
    null,
  );
  const [notesByStage, setNotesByStage] = useState<Record<string, string>>({});
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    void loadWorkflows().catch(() => undefined);
  }, [loadWorkflows]);

  const activeWorkflow = useMemo(
    () =>
      selectedWorkflowId
        ? (workflows.find((item) => item.id === selectedWorkflowId) ?? null)
        : null,
    [workflows, selectedWorkflowId],
  );

  const tasksById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );
  const providerNameById = useMemo(
    () =>
      new Map(
        providers.map((provider) => [provider.id, providerLabel(provider)]),
      ),
    [providers],
  );
  const workspacesById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws])),
    [workspaces],
  );

  const activeWorkspace = activeWorkflow
    ? workspacesById.get(activeWorkflow.workspaceId)
    : undefined;
  const isLocalProjectWorkflow = Boolean(
    activeWorkflow &&
      !isScratchWorkspace(activeWorkflow.workspaceId) &&
      !activeWorkspace?.sshHostId,
  );
  const sampleCheckTaskId = useMemo(
    () =>
      activeWorkflow?.stages.find((stage) => Boolean(stage.taskId))?.taskId ??
      null,
    [activeWorkflow],
  );

  // Read-only probe of braid.json scripts.check availability; NEVER executes any script automatically.
  useEffect(() => {
    if (!isLocalProjectWorkflow || !sampleCheckTaskId) {
      setProjectCheckCommand(null);
      return;
    }
    let cancelled = false;
    void api
      .workspaceProjectConfig(sampleCheckTaskId)
      .then((cfg) => {
        if (!cancelled) {
          setProjectCheckCommand(cfg?.checkCommand ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) setProjectCheckCommand(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isLocalProjectWorkflow, sampleCheckTaskId]);

  if (!activeWorkflow) {
    return <WorkflowLauncher />;
  }

  const templateDisplayName = getWorkflowTemplateDisplayName(activeWorkflow, t);
  const rows = groupStagesForDisplay(activeWorkflow.stages);
  const workspaceName = isScratchWorkspace(activeWorkflow.workspaceId)
    ? t("workflows.detail.textOnlyShort")
    : (workspacesById.get(activeWorkflow.workspaceId)?.name ??
      t("workflows.detail.projectFallback"));

  async function handleAdvance(stageId: string) {
    if (!activeWorkflow || advancingStageId !== null) return;
    setAdvancingStageId(stageId);
    try {
      const note = notesByStage[stageId]?.trim() || null;
      const updated = await advanceWorkflow({
        workflowId: activeWorkflow.id,
        stageId,
        customPrompt: note,
      });
      const stageTitle =
        updated.stages.find((s) => s.spec.id === stageId)?.spec.title ??
        stageId;
      setNotesByStage((prev) => ({ ...prev, [stageId]: "" }));
      toast(t("workflows.detail.advancedToast", { stage: stageTitle }));
    } catch (error) {
      reportError(error);
    } finally {
      setAdvancingStageId(null);
    }
  }

  async function handleRunStageCheck(stageId: string) {
    if (
      !activeWorkflow ||
      checkingStageId !== null ||
      advancingStageId !== null
    ) {
      return;
    }
    setCheckingStageId(stageId);
    try {
      const updated = await runStageCheck(activeWorkflow.id, stageId);
      const stage = updated.stages.find((item) => item.spec.id === stageId);
      const stageTitle = stage?.spec.title ?? stageId;
      if (stage?.checkPassed) {
        toast(t("workflows.detail.checkPassedToast", { stage: stageTitle }));
      } else {
        toast(
          t("workflows.detail.checkFailedToast", { stage: stageTitle }),
          "error",
        );
      }
    } catch (error) {
      reportError(error);
    } finally {
      setCheckingStageId(null);
    }
  }

  async function handleDeleteCurrent() {
    if (!activeWorkflow || deleting) return;
    setDeleting(true);
    try {
      await removeWorkflow(activeWorkflow.id);
      toast(t("workflows.detail.deletedToast"));
      setDeleteDialogOpen(false);
    } catch (error) {
      reportError(error);
    } finally {
      setDeleting(false);
    }
  }

  let runningIndex = 0;

  return (
    <div className="workflows-page">
      <WorkspaceHeader
        icon={<Workflow size={16} aria-hidden="true" />}
        title={activeWorkflow.title}
        meta={
          <>
            <RunStatusBadge status={activeWorkflow.status} />
            <span className="workflow-chip workflow-chip--accent">
              {templateDisplayName}
            </span>
            <span className="workflow-chip">{workspaceName}</span>
          </>
        }
        actions={
          <>
            <Button
              variant="ghost"
              disabled={loading}
              onClick={() => void loadWorkflows().catch(reportError)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t("workflows.detail.refresh")}</span>
            </Button>
            <Button variant="ghost" onClick={() => selectWorkflow(null)}>
              <Plus size={13} aria-hidden="true" />
              <span>{t("workflows.new")}</span>
            </Button>
            <Button variant="ghost" onClick={() => setDeleteDialogOpen(true)}>
              <Trash2 size={13} aria-hidden="true" />
              <span>{t("workflows.detail.delete")}</span>
            </Button>
          </>
        }
      />

      <ScrollArea className="workflows-scroll">
        <div className="workflow-detail">
          <section className="workflow-goal-box">
            <span className="workflow-goal-label">
              {t("workflows.detail.goalTitle")}
            </span>
            <p className="workflow-goal-text">{activeWorkflow.goal}</p>
          </section>

          <section
            className="workflow-pipeline"
            aria-label={t("workflows.detail.pipelineAria")}
          >
            {rows.map((row, rowIdx) => {
              const isParallel = row.stages.length > 1;
              const rowKey = row.stages.map((s) => s.spec.id).join("__");
              return (
                <div key={rowKey} className="workflow-pipeline-segment">
                  {rowIdx > 0 && (
                    <div className="workflow-connector" aria-hidden="true">
                      <ArrowDown size={15} />
                    </div>
                  )}
                  {isParallel && (
                    <div className="workflow-parallel-label">
                      {t("workflows.detail.parallelGroupHeader")}
                    </div>
                  )}
                  <div
                    className={
                      isParallel
                        ? "workflow-stage-row workflow-stage-row--parallel"
                        : "workflow-stage-row"
                    }
                  >
                    {row.stages.map((stage) => {
                      runningIndex += 1;
                      const stepNum = runningIndex;
                      return (
                        <WorkflowStageCard
                          key={stage.spec.id}
                          run={activeWorkflow}
                          stage={stage}
                          stageNumber={stepNum}
                          tasksById={tasksById}
                          providerName={
                            providerNameById.get(stage.spec.provider) ??
                            stage.spec.provider
                          }
                          projectCheckCommand={projectCheckCommand}
                          advancingStageId={advancingStageId}
                          checkingStageId={checkingStageId}
                          noteValue={notesByStage[stage.spec.id] ?? ""}
                          onNoteChange={(value) =>
                            setNotesByStage((prev) => ({
                              ...prev,
                              [stage.spec.id]: value,
                            }))
                          }
                          onOpenTask={(taskId) => selectTask(taskId)}
                          onAdvance={(stageId) => void handleAdvance(stageId)}
                          onRunStageCheck={(stageId) =>
                            void handleRunStageCheck(stageId)
                          }
                        />
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </section>
        </div>

        <Dialog.Root
          open={deleteDialogOpen}
          onOpenChange={(open) => {
            if (!open && !deleting) setDeleteDialogOpen(false);
          }}
        >
          <Dialog.Content size="sm">
            <Dialog.Title className="ui-dialog-title">
              {t("workflows.detail.deleteDialogTitle")}
            </Dialog.Title>
            <Dialog.Description className="ui-dialog-description">
              {t("workflows.detail.deleteDialogBody", {
                title: activeWorkflow.title,
              })}
            </Dialog.Description>
            <DialogFooter>
              <Button
                variant="ghost"
                disabled={deleting}
                onClick={() => setDeleteDialogOpen(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="danger"
                disabled={deleting}
                onClick={() => void handleDeleteCurrent()}
              >
                {t("workflows.detail.deleteConfirm")}
              </Button>
            </DialogFooter>
          </Dialog.Content>
        </Dialog.Root>
      </ScrollArea>
    </div>
  );
}
