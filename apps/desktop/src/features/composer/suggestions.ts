import type { SlashCommand, WorkspaceId } from "@braid/protocol-ts";
import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { api } from "../../lib/ipc";
import { isScratchWorkspace } from "../../stores/workspaces";

export function suggestionAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  const after = text.slice(caret);
  const command = /(?:^|\n)[\t ]*\/(?<query>[\p{L}\p{N}_:.-]*)$/u.exec(before);
  if (command?.groups) {
    const { query } = command.groups;
    return {
      kind: "command" as const,
      query,
      start: caret - query.length - 1,
      end: caret + (/^[\p{L}\p{N}_:.-]*/u.exec(after)?.[0].length ?? 0),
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
                value: path,
              })),
            });
        },
        () => {
          if (active)
            setFiles({
              query,
              workspaceId,
              options: [],
              error: t("composer.suggestions.searchError"),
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
    const q = trigger.query.trim().toLowerCase();
    const ranked = commands.flatMap(
      ({ name, description, inputHint }, index) => {
        const label = name.startsWith("/") ? name : `/${name}`;
        const bare = label.slice(1).toLowerCase();
        const detail = [description, inputHint].filter(Boolean).join(" · ");
        const detailLower = detail.toLowerCase();

        let rank = -1;
        if (!q) {
          rank = 0;
        } else if (bare.startsWith(q)) {
          rank = 0;
        } else if (bare.includes(q)) {
          rank = 1;
        } else if (detailLower.includes(q)) {
          rank = 2;
        }
        if (rank < 0) return [];
        return [{ rank, index, option: { label, value: label, detail } }];
      },
    );
    ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
    return {
      options: ranked.map(({ option }) => option),
      pending: false,
      error: undefined,
    };
  }
  if (
    query !== null &&
    files?.query === query &&
    files.workspaceId === workspaceId
  )
    return { options: files.options, pending: false, error: files.error };
  return { options: [], pending: query !== null, error: undefined };
}
