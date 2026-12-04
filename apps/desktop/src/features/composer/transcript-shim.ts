import type {
  SlashCommand,
  TaskEventEnvelope,
  TaskId,
} from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { api } from "../../lib/ipc";

const emptyCommands: SlashCommand[] = [];

/** Temporary WP-17 bridge until WP-16 exposes the transcript selector. */
export function useAvailableCommands(taskId: TaskId | null): SlashCommand[] {
  const [latest, setLatest] = useState<{
    taskId: TaskId;
    commands: SlashCommand[];
  }>();

  useEffect(() => {
    if (!taskId) return;
    let active = true;
    let latestSeq = 0;
    function receive({ taskId: id, seq, event }: TaskEventEnvelope) {
      if (
        !active ||
        id !== taskId ||
        seq <= latestSeq ||
        event.type !== "commandsAvailable"
      )
        return;
      latestSeq = seq;
      setLatest({ taskId: id, commands: event.commands });
    }
    const unlisten = api.onTaskEvent(receive);
    async function loadHistory(id: TaskId) {
      const pageSize = 256;
      let afterSeq = 0;
      while (active) {
        const events = await api.taskEvents(id, afterSeq, pageSize);
        if (!active) return;
        for (const event of events) receive(event);
        const last = events.at(-1);
        if (events.length < pageSize || !last || last.seq <= afterSeq) return;
        afterSeq = last.seq;
      }
    }
    void loadHistory(taskId).catch(() => {
      // The live subscription can still deliver commands when the session starts.
    });
    return () => {
      active = false;
      unlisten();
    };
  }, [taskId]);

  return latest?.taskId === taskId ? latest.commands : emptyCommands;
}
