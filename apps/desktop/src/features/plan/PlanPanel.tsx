import type { PlanStatus } from "@braid/protocol-ts";
import { CheckCircle2, Circle, CircleDot, ListTodo } from "lucide-react";
import { useMemo } from "react";
import { EmptyState, ScrollArea } from "../../components/ui";
import { useSelectedTask } from "../../stores/ui";
import { useLatestPlan } from "../changes/transcript-shim";
import "./plan.css";

const priorityLabels: Record<string, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

function PlanStatusIcon({ status }: { status: PlanStatus }) {
  if (status === "completed") {
    return (
      <CheckCircle2 size={15} className="plan-item-icon" aria-hidden="true" />
    );
  }
  if (status === "inProgress") {
    return (
      <CircleDot size={15} className="plan-item-icon" aria-hidden="true" />
    );
  }
  return <Circle size={15} className="plan-item-icon" aria-hidden="true" />;
}

/** Displays the latest checklist reported by the agent for the active task. */
export function PlanPanel() {
  const task = useSelectedTask();
  const entries = useLatestPlan(task?.id);

  const keyedEntries = useMemo(() => {
    const seen = new Map<string, number>();
    return entries.map((entry) => {
      const count = (seen.get(entry.content) ?? 0) + 1;
      seen.set(entry.content, count);
      return {
        key: `${entry.content}#${count}`,
        entry,
      };
    });
  }, [entries]);

  if (!task || entries.length === 0) {
    return (
      <div className="plan-panel">
        <EmptyState
          icon={<ListTodo size={22} aria-hidden="true" />}
          title="本任务还没有计划"
        />
      </div>
    );
  }

  const completedCount = entries.filter(
    (entry) => entry.status === "completed",
  ).length;

  return (
    <section className="plan-panel" aria-label="任务计划">
      <header className="plan-header">
        <span>当前计划</span>
        <span>
          已完成 {completedCount} / {entries.length}
        </span>
      </header>
      <ScrollArea className="plan-scroll">
        <ul className="plan-list">
          {keyedEntries.map(({ key, entry }) => (
            <li key={key} className="plan-item" data-status={entry.status}>
              <PlanStatusIcon status={entry.status} />
              <span className="plan-item-text">{entry.content}</span>
              {entry.priority && (
                <span className="plan-item-priority">
                  {priorityLabels[entry.priority] ?? entry.priority}
                </span>
              )}
            </li>
          ))}
        </ul>
      </ScrollArea>
    </section>
  );
}
