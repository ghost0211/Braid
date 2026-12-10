import type { PlanStatus } from "@braid/protocol-ts";
import { CheckCircle2, Circle, CircleDot, ListTodo } from "lucide-react";
import { useMemo } from "react";
import { EmptyState, ScrollArea } from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { useLatestPlan } from "../../stores/transcript";
import { useSelectedTask } from "../../stores/ui";
import "./plan.css";

const priorityLabelKeys: Record<string, MessageKey> = {
  high: "plan.priority.high",
  medium: "plan.priority.medium",
  low: "plan.priority.low",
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
  const t = useT();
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
          title={t("plan.empty")}
        />
      </div>
    );
  }

  const completedCount = entries.filter(
    (entry) => entry.status === "completed",
  ).length;

  return (
    <section className="plan-panel" aria-label={t("plan.panelAria")}>
      <header className="plan-header">
        <span>{t("plan.heading")}</span>
        <span>
          {t("plan.completedRatio", {
            done: completedCount,
            total: entries.length,
          })}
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
                  {priorityLabelKeys[entry.priority]
                    ? t(priorityLabelKeys[entry.priority])
                    : entry.priority}
                </span>
              )}
            </li>
          ))}
        </ul>
      </ScrollArea>
    </section>
  );
}
