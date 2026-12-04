import type { SlashCommand, WorkspaceId } from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { api } from "../../lib/ipc";
import { isScratchWorkspace } from "../../stores/workspaces";
import { fileMention } from "./prompt";

export function suggestionAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  const after = text.slice(caret);
  const command = /(?:^|\n)[\t ]*\/(?<query>[\w-]*)$/.exec(before);
  if (command?.groups) {
    const { query } = command.groups;
    return {
      kind: "command" as const,
      query,
      start: caret - query.length - 1,
      end: caret + (/^[\w-]*/.exec(after)?.[0].length ?? 0),
    };
  }

  const file =
    /(?:^|[\s([{（【])@(?<query>"[^"\r\n]*|[^\s"@()[\]{}<>，。！？、；：）》,!?;:]*)$/.exec(
      before,
    );
  if (!file?.groups) return null;
  const { query } = file.groups;
  const quoted = query.startsWith('"');
  const suffix = quoted
    ? /^[^"\r\n]*"/
    : /^[^\s"@()[\]{}<>，。！？、；：）》,!?;:]*/;
  return {
    kind: "file" as const,
    query: quoted ? query.slice(1) : query,
    start: caret - query.length - 1,
    end: caret + (suffix.exec(after)?.[0].length ?? 0),
  };
}

export interface Suggestion {
  label: string;
  value: string;
  detail?: string;
}

export function useSuggestions(
  workspaceId: WorkspaceId | null,
  trigger: ReturnType<typeof suggestionAt>,
  commands: readonly SlashCommand[],
) {
  const hasWorkspace = !isScratchWorkspace(workspaceId);
  const query =
    trigger?.kind === "file" && hasWorkspace
      ? trigger.query.replaceAll("\\", "/")
      : null;
  const [files, setFiles] = useState<{
    query: string;
    workspaceId: WorkspaceId;
    options: Suggestion[];
    error?: string;
  }>();

  useEffect(() => {
    if (query === null || !workspaceId || !hasWorkspace) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      void api.workspaceSearchFiles(workspaceId, query, 12).then(
        (paths) => {
          if (active)
            setFiles({
              query,
              workspaceId,
              options: paths.map((path) => ({
                label: path,
                value: fileMention(path),
              })),
            });
        },
        () => {
          if (active)
            setFiles({
              query,
              workspaceId,
              options: [],
              error: "无法搜索工作区文件",
            });
        },
      );
    }, 80);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [query, workspaceId, hasWorkspace]);

  if (trigger?.kind === "command") {
    const options = commands.flatMap(({ name, description, inputHint }) => {
      const label = name.startsWith("/") ? name : `/${name}`;
      return label.toLowerCase().startsWith(`/${trigger.query.toLowerCase()}`)
        ? [
            {
              label,
              value: label,
              detail: [description, inputHint].filter(Boolean).join(" · "),
            },
          ]
        : [];
    });
    return { options, pending: false, error: undefined };
  }
  if (
    query !== null &&
    files?.query === query &&
    files.workspaceId === workspaceId
  )
    return { options: files.options, pending: false, error: files.error };
  return { options: [], pending: query !== null, error: undefined };
}
