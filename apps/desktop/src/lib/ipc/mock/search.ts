import type { SearchHit, Task, TaskEventEnvelope } from "@braid/protocol-ts";

export function eventText(
  event: TaskEventEnvelope["event"],
): string | undefined {
  switch (event.type) {
    case "turnStarted":
      return event.content
        .flatMap((block) => ("text" in block ? [block.text.text] : []))
        .join("\n");
    case "turnSteered":
    case "messageDelta":
      return event.text;
    case "reasoningDelta":
      return "正在思考…";
    case "toolCallStarted":
    case "toolCallUpdated":
      return event.title ?? undefined;
    case "fileChanged":
      return `改动 ${event.path}`;
    case "planUpdated":
      return (
        event.entries.find((entry) => entry.status === "inProgress")?.content ??
        "计划已更新"
      );
    case "permissionRequested":
      return `等待审批：${event.title}`;
    case "permissionResolved":
      return event.byPolicy ? "由审批策略自动处理" : "审批已处理";
    case "questionRequested":
      return `等待回答：${event.title || event.questions[0]?.prompt || "请回答问题"}`;
    case "questionResolved":
      return event.dismissed ? "已跳过问卷" : "已提交问卷回答";
    case "error":
    case "notice":
      return event.message;
  }
}

export function compactActivity(text: string | undefined) {
  return text?.trim().replace(/\s+/g, " ").slice(0, 160) || undefined;
}

export function searchMockTasks(
  tasks: Iterable<Task>,
  histories: ReadonlyMap<string, TaskEventEnvelope[]>,
  rawQuery: string,
  workspaceId?: string,
  limit = 30,
): SearchHit[] {
  const query = [...rawQuery.trim().toLowerCase()].slice(0, 160).join("");
  if (!query || limit <= 0 || query.includes("\0")) return [];
  const titles: SearchHit[] = [];
  const messages: SearchHit[] = [];
  for (const task of [...tasks].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (workspaceId != null && task.workspaceId !== workspaceId) continue;
    const taskFields = { taskId: task.id, taskTitle: task.title };
    if (task.title.toLowerCase().includes(query)) {
      titles.push({ ...taskFields, seq: null, snippet: task.title });
    }
    const documents = new Map<string, { seq: number; text: string }>();
    for (const { event, seq } of histories.get(task.id) ?? []) {
      if (event.type === "turnStarted") {
        documents.set(`prompt:${seq}`, { seq, text: eventText(event) ?? "" });
      } else if (event.type === "messageDelta") {
        const key = `message:${event.itemId}`;
        const document = documents.get(key);
        if (document) document.text += event.text;
        else documents.set(key, { seq, text: event.text });
      }
    }
    for (const { seq, text } of [...documents.values()].reverse()) {
      const index = text.toLowerCase().indexOf(query);
      if (index < 0) continue;
      const start = Math.max(0, index - 40);
      const end = Math.min(text.length, index + query.length + 50);
      const snippet = `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
      messages.push({
        ...taskFields,
        seq,
        snippet: snippet.replace(/\s+/g, " "),
      });
    }
  }
  const capped = Math.min(limit, 100);
  const titleHits = titles.slice(
    0,
    capped - Math.min(messages.length, Math.floor(capped / 2)),
  );
  return [...titleHits, ...messages.slice(0, capped - titleHits.length)];
}
