import type { PlanEntry, TaskEventEnvelope } from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { api } from "../../lib/ipc";

export interface TurnSummary {
  turnId: string;
  index: number;
  label: string;
  startedAt: number;
  endedAt: number | null;
}

const EVENT_PAGE_SIZE = 1000;

async function fetchAllTaskEvents(
  taskId: string,
  isCancelled: () => boolean,
): Promise<TaskEventEnvelope[]> {
  const all: TaskEventEnvelope[] = [];
  let afterSeq = 0;

  while (!isCancelled()) {
    const page = await api.taskEvents(taskId, afterSeq, EVENT_PAGE_SIZE);
    if (isCancelled() || page.length === 0) break;
    all.push(...page);
    afterSeq = page[page.length - 1].seq;
    if (page.length < EVENT_PAGE_SIZE) break;
  }

  return all;
}

function reduceLatestPlan(
  current: PlanEntry[],
  envelope: TaskEventEnvelope,
): PlanEntry[] {
  if (envelope.event.type === "planUpdated") {
    return envelope.event.entries;
  }
  return current;
}

function reduceTurns(
  current: TurnSummary[],
  envelope: TaskEventEnvelope,
): TurnSummary[] {
  const { event, ts } = envelope;
  if (event.type === "turnStarted") {
    if (current.some((item) => item.turnId === event.turnId)) {
      return current;
    }
    const index = current.length + 1;
    return [
      ...current,
      {
        turnId: event.turnId,
        index,
        label: `第 ${index} 轮`,
        startedAt: ts,
        endedAt: null,
      },
    ];
  }
  if (event.type === "turnCompleted") {
    let updated = false;
    const next = current.map((item) => {
      if (item.turnId !== event.turnId || item.endedAt === ts) return item;
      updated = true;
      return { ...item, endedAt: ts };
    });
    return updated ? next : current;
  }
  return current;
}

/**
 * Temporary shim for WP-16's `useLatestPlan(taskId)`.
 * Subscribes to `api.taskEvents` and `api.onTaskEvent`.
 */
export function useLatestPlan(taskId: string | null | undefined): PlanEntry[] {
  const [plan, setPlan] = useState<PlanEntry[]>([]);

  useEffect(() => {
    setPlan([]);
    if (!taskId) return;

    let cancelled = false;
    let maxSeq = 0;
    const buffered: TaskEventEnvelope[] = [];
    let hydrated = false;

    const unsubscribe = api.onTaskEvent((envelope) => {
      if (cancelled || envelope.taskId !== taskId) return;
      if (!hydrated) {
        buffered.push(envelope);
        return;
      }
      if (envelope.seq <= maxSeq) return;
      maxSeq = envelope.seq;
      if (envelope.event.type === "planUpdated") {
        setPlan(envelope.event.entries);
      }
    });

    void fetchAllTaskEvents(taskId, () => cancelled)
      .then((history) => {
        if (cancelled) return;
        let next: PlanEntry[] = [];
        for (const env of history) {
          if (env.seq > maxSeq) maxSeq = env.seq;
          next = reduceLatestPlan(next, env);
        }
        for (const env of buffered) {
          if (env.seq > maxSeq) {
            maxSeq = env.seq;
            next = reduceLatestPlan(next, env);
          }
        }
        hydrated = true;
        setPlan(next);
      })
      .catch(() => {
        hydrated = true;
      });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [taskId]);

  return plan;
}

/**
 * Temporary shim for WP-16's `useTurns(taskId)`.
 * Derives turn boundaries from `turnStarted` / `turnCompleted` events.
 */
export function useTurns(taskId: string | null | undefined): TurnSummary[] {
  const [turns, setTurns] = useState<TurnSummary[]>([]);

  useEffect(() => {
    setTurns([]);
    if (!taskId) return;

    let cancelled = false;
    let maxSeq = 0;
    const buffered: TaskEventEnvelope[] = [];
    let hydrated = false;

    const unsubscribe = api.onTaskEvent((envelope) => {
      if (cancelled || envelope.taskId !== taskId) return;
      if (!hydrated) {
        buffered.push(envelope);
        return;
      }
      if (envelope.seq <= maxSeq) return;
      maxSeq = envelope.seq;
      if (
        envelope.event.type === "turnStarted" ||
        envelope.event.type === "turnCompleted"
      ) {
        setTurns((prev) => reduceTurns(prev, envelope));
      }
    });

    void fetchAllTaskEvents(taskId, () => cancelled)
      .then((history) => {
        if (cancelled) return;
        let next: TurnSummary[] = [];
        for (const env of history) {
          if (env.seq > maxSeq) maxSeq = env.seq;
          next = reduceTurns(next, env);
        }
        for (const env of buffered) {
          if (env.seq > maxSeq) {
            maxSeq = env.seq;
            next = reduceTurns(next, env);
          }
        }
        hydrated = true;
        setTurns(next);
      })
      .catch(() => {
        hydrated = true;
      });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [taskId]);

  return turns;
}
