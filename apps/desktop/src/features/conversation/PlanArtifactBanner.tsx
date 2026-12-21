import type { Task } from "@braid/protocol-ts";
import { ChevronRight, FileText, ListChecks } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Button } from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import type { TranscriptItem } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { collectArtifacts } from "../artifacts/artifacts";
import {
  parseTaskChecklist,
  partitionPlanArtifacts,
  recordPlanSnapshot,
  setTaskChecklistCache,
  usePlanAnnotations,
  usePlanVersions,
  useTaskChecklist,
} from "../artifacts/plan-artifacts";
import "./plan-artifact.css";

export interface PlanArtifactBannerProps {
  task: Task;
  items: readonly TranscriptItem[] | undefined;
}

/**
 * Compact single-line banner at the top of ConversationView offering one-click
 * access to implementation plan review when the Artifacts right tab is not open.
 */
export function PlanArtifactBanner({ task, items }: PlanArtifactBannerProps) {
  const tr = useT();
  const rightPanelOpen = useUiStore((state) => state.rightPanelOpen);
  const rightTab = useUiStore((state) => state.rightTab);
  const syncedRef = useRef(new Set<string>());

  const { planArtifact, tasksArtifact } = useMemo(() => {
    const discovered = collectArtifacts({
      diffs: [],
      items: items ?? [],
      taskCwd: task.cwd,
    });
    const { pinned } = partitionPlanArtifacts(discovered);
    return {
      planArtifact:
        pinned.find((entry) => entry.role === "plan")?.artifact ?? null,
      tasksArtifact:
        pinned.find((entry) => entry.role === "tasks")?.artifact ?? null,
    };
  }, [items, task.cwd]);

  const artifactsTabVisible = rightPanelOpen && rightTab === "artifacts";
  const versions = usePlanVersions(task.id, planArtifact?.path ?? null);
  const annotations = usePlanAnnotations(task.id, planArtifact?.path ?? null);
  const checklist = useTaskChecklist(task.id, tasksArtifact?.path ?? null);

  useEffect(() => {
    if (!planArtifact || artifactsTabVisible) return;
    let cancelled = false;

    const syncPlan = async () => {
      const planKey = `${task.id}:${planArtifact.path}:${planArtifact.lastSeq}`;
      if (!syncedRef.current.has(planKey)) {
        syncedRef.current.add(planKey);
        try {
          const res = await api.fileRead(task.id, planArtifact.path);
          if (!cancelled && !res.binary && res.text != null) {
            recordPlanSnapshot(task.id, planArtifact.path, res.text, {
              seq: planArtifact.lastSeq,
            });
          }
        } catch {
          // Ignore background metadata fetch failure in lightweight banner.
        }
      }

      if (tasksArtifact) {
        const tasksKey = `${task.id}:${tasksArtifact.path}:${tasksArtifact.lastSeq}`;
        if (!syncedRef.current.has(tasksKey)) {
          syncedRef.current.add(tasksKey);
          try {
            const res = await api.fileRead(task.id, tasksArtifact.path);
            if (!cancelled && !res.binary && res.text != null) {
              recordPlanSnapshot(task.id, tasksArtifact.path, res.text, {
                seq: tasksArtifact.lastSeq,
              });
              setTaskChecklistCache(
                task.id,
                tasksArtifact.path,
                parseTaskChecklist(res.text),
                tasksArtifact.lastSeq,
              );
            }
          } catch {
            // Ignore background metadata fetch failure in lightweight banner.
          }
        }
      }
    };

    void syncPlan();
    return () => {
      cancelled = true;
    };
  }, [artifactsTabVisible, planArtifact, task.id, tasksArtifact]);

  const handleOpenReview = useCallback(() => {
    if (!planArtifact) return;
    useUiStore
      .getState()
      .openRightPanel("artifacts", { path: planArtifact.path });
  }, [planArtifact]);

  if (!planArtifact || artifactsTabVisible) {
    return null;
  }

  const latestVersion = versions[versions.length - 1]?.version ?? 1;

  return (
    <section
      className="plan-artifact-banner-wrap"
      aria-label={tr("artifacts.plan.bannerAria")}
    >
      <div className="plan-artifact-banner">
        <span className="plan-artifact-banner-icon" aria-hidden="true">
          <FileText size={13} />
        </span>
        <span className="plan-artifact-banner-label">
          {tr("artifacts.plan.role.plan")}
        </span>
        <span className="plan-artifact-banner-version">
          {tr("artifacts.plan.versionBadge", { version: latestVersion })}
        </span>

        {checklist && checklist.progress.total > 0 && (
          <>
            <span className="plan-artifact-banner-sep" aria-hidden="true">
              ·
            </span>
            <span className="plan-artifact-banner-progress">
              <ListChecks size={12} aria-hidden="true" />
              <span>
                {tr("artifacts.plan.bannerProgress", {
                  done: checklist.progress.done,
                  total: checklist.progress.total,
                })}
              </span>
            </span>
          </>
        )}

        {annotations.length > 0 && (
          <>
            <span className="plan-artifact-banner-sep" aria-hidden="true">
              ·
            </span>
            <span className="plan-artifact-banner-notes">
              {tr("artifacts.plan.bannerAnnotations", {
                count: annotations.length,
              })}
            </span>
          </>
        )}

        <Button
          variant="ghost"
          className="plan-artifact-banner-action"
          onClick={handleOpenReview}
        >
          <span>{tr("artifacts.plan.openReview")}</span>
          <ChevronRight size={12} aria-hidden="true" />
        </Button>
      </div>
    </section>
  );
}
