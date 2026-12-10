import { lazy, Suspense, useEffect } from "react";
import { registerCommand } from "../../app/commands";
import { zhCN } from "../../i18n";
import { commandSearchSynonyms } from "../../i18n/search-keywords";
import { openImportSessions, useImportSessions } from "./import-sessions-state";

const ImportSessionsContent = lazy(() => import("./ImportSessionsContent"));

export { openImportSessions } from "./import-sessions-state";

/** Mounts the native history dialog and registers its command-palette entry. */
export function ImportSessionsDialog() {
  const open = useImportSessions((state) => state.open);
  useEffect(
    () =>
      registerCommand({
        id: "tasks.import-history",
        title: zhCN["command.importHistory"],
        titleKey: "command.importHistory",
        keywords: commandSearchSynonyms.importHistory,
        run: openImportSessions,
      }),
    [],
  );
  return open ? (
    <Suspense fallback={null}>
      <ImportSessionsContent />
    </Suspense>
  ) : null;
}
