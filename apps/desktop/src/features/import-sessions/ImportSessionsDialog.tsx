import { lazy, Suspense, useEffect } from "react";
import { registerCommand } from "../../app/commands";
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
        title: "导入历史会话",
        keywords: [
          "import",
          "history",
          "agy",
          "antigravity",
          "codex",
          "opencode",
        ],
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
