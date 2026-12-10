import type { Task } from "@braid/protocol-ts";
import {
  ArrowDownRight,
  ArrowUpLeft,
  ChevronDown,
  GitFork,
} from "lucide-react";
import { DropdownMenu } from "../../components/ui";
import { useT } from "../../i18n";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import "./handoff.css";

/** Displays navigable task ancestry and outgoing handoffs. */
export function TaskLineage({
  task,
  inInfo = false,
}: {
  task: Task;
  inInfo?: boolean;
}) {
  const t = useT();
  const tasks = useTasksStore((state) => state.tasks);
  const selectTask = useUiStore((state) => state.selectTask);
  const parent = tasks.find(({ id }) => id === task.parent?.taskId);
  const children = tasks.filter(
    ({ parent }) => parent?.kind === "handoff" && parent.taskId === task.id,
  );
  if (!task.parent && children.length === 0) return null;

  const parentIsFork = task.parent?.kind === "fork";
  const parentTitle = parent?.title ?? t("handoff.lineage.deletedTask");
  const parentLabel = parentIsFork
    ? t("handoff.lineage.forkedFrom", { title: parentTitle })
    : t("handoff.lineage.handedOffFrom", { title: parentTitle });
  const parentLink = task.parent && (
    <button
      type="button"
      className="handoff-link"
      title={parentLabel}
      disabled={!parent}
      onClick={() => {
        if (parent) selectTask(parent.id);
      }}
    >
      {parentIsFork ? (
        <GitFork size={12} aria-hidden="true" />
      ) : (
        <ArrowUpLeft size={12} aria-hidden="true" />
      )}
      <span>{parentLabel}</span>
    </button>
  );
  const childLinks = children.map((child) => {
    const label = t("handoff.lineage.handedOffTo", { title: child.title });
    return (
      <button
        key={child.id}
        type="button"
        className="handoff-link"
        title={label}
        onClick={() => selectTask(child.id)}
      >
        <ArrowDownRight size={12} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
  });

  if (inInfo)
    return (
      <div className="info-row">
        <dt className="info-label">{t("handoff.lineage.relatedTasks")}</dt>
        <dd className="handoff-lineage-info">
          {parentLink}
          {childLinks}
        </dd>
      </div>
    );

  return (
    <div className="handoff-lineage-header">
      {parentLink}
      {children.length <= 1 ? (
        childLinks
      ) : (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button type="button" className="handoff-link">
              <ArrowDownRight size={12} aria-hidden="true" />
              <span>
                {t("handoff.lineage.handedOffToCount", {
                  count: children.length,
                })}
              </span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="start">
            {children.map((child) => (
              <DropdownMenu.Item
                key={child.id}
                className="ui-menu-item"
                onSelect={() => selectTask(child.id)}
              >
                {child.title}
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      )}
    </div>
  );
}
