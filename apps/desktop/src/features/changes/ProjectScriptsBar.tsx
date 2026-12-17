import type {
  ProjectConfigInfo,
  ProjectScriptKind,
  ProjectScriptRunResult,
  Task,
} from "@braid/protocol-ts";
import { RefreshCw, SquareTerminal } from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  toast,
} from "../../components/ui";
import { t, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useUiStore } from "../../stores/ui";
import { openWebLink } from "../preview/url";

/** Pass reviewed output as data, keeping external content distinct from instructions. */
export async function sendForRepair(
  taskId: string,
  data: Record<string, unknown>,
) {
  await api.taskPrompt(taskId, [
    {
      text: {
        text: [
          t("projectHooks.instruction"),
          JSON.stringify(data, null, 2),
        ].join("\n\n"),
      },
    },
  ]);
  toast(t("projectHooks.sent"));
}

/** Configured actions only. The dialog pins the exact configuration the user saw. */
export function ProjectScriptsBar({ task }: { task: Task }) {
  const tr = useT();
  const [config, setConfig] = useState<ProjectConfigInfo | null>(null);
  const [pending, setPending] = useState<ProjectConfigInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<
    | (ProjectScriptRunResult & { kind: ProjectScriptKind; command: string })
    | null
  >(null);
  useEffect(() => {
    void revision;
    let active = true;
    void api
      .workspaceProjectConfig(task.id)
      .then((value) => {
        if (active) {
          setConfig(value);
          setError("");
        }
      })
      .catch((e) => {
        if (active) {
          setError(e?.message ?? String(e));
          setConfig(null);
        }
      });
    return () => {
      active = false;
    };
  }, [task.id, revision]);

  if (!error && !config?.setupCommand && !config?.dev && !config?.checkCommand)
    return null;

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  }

  function run(kind: ProjectScriptKind, snapshot: ProjectConfigInfo) {
    const command =
      kind === "setup" ? snapshot.setupCommand : snapshot.checkCommand;
    if (!command) return;
    setPending(null);
    setResult(null);
    void perform(async () => {
      const value = await api.workspaceRunScript(
        task.id,
        kind,
        snapshot.sha256,
      );
      setResult({ ...value, kind, command });
    });
  }

  async function dev() {
    if (!config?.dev) return;
    const { useTerminalStore } = await import("../terminal/store");
    const terminal = await useTerminalStore.getState().addTab(task.id);
    if (!terminal) throw new Error(tr("projectHooks.terminal"));
    await api.terminalWrite(terminal, `${config.dev.command}\r`);
    useUiStore.getState().openRightPanel("terminal");
  }
  const url = config?.dev?.previewUrl;
  return (
    <div className="project-hooks">
      <div className="project-row">
        <SquareTerminal size={14} aria-hidden="true" />
        {error && <span role="alert">{error}</span>}
        {config?.setupCommand && (
          <Button
            variant="ghost"
            disabled={busy}
            title={config.setupCommand}
            onClick={() => setPending(config)}
          >
            {tr("projectHooks.setup")}
          </Button>
        )}
        {config?.dev && (
          <Button
            variant="ghost"
            disabled={busy}
            title={config.dev.command}
            onClick={() => void perform(dev)}
          >
            {tr("projectHooks.dev")}
          </Button>
        )}
        {url && (
          <Button
            variant="ghost"
            title={url}
            onClick={() =>
              void openWebLink(url, {
                openInPreview: (targetUrl) =>
                  useUiStore
                    .getState()
                    .openRightPanel("preview", { url: targetUrl }),
              }).catch((err) =>
                setError(err instanceof Error ? err.message : String(err)),
              )
            }
          >
            {tr("projectHooks.preview")}
          </Button>
        )}
        {config?.checkCommand && (
          <Button
            variant="ghost"
            disabled={busy}
            title={config.checkCommand}
            onClick={() => run("check", config)}
          >
            {tr("projectHooks.check")}
          </Button>
        )}
        <IconButton
          label={tr("projectHooks.reload")}
          disabled={busy}
          onClick={() => {
            setResult(null);
            setRevision((n) => n + 1);
          }}
        >
          <RefreshCw size={13} />
        </IconButton>
      </div>
      {busy && <span role="status">{tr("projectHooks.busy")}</span>}
      {result && (
        <details open>
          <summary data-failed={result.exitCode !== 0}>
            {result.command} ·{" "}
            {tr("projectHooks.result", {
              code: result.exitCode,
              ms: result.durationMs,
            })}
          </summary>
          {result.truncated && tr("projectHooks.tail")}
          <pre className="project-output">{result.output}</pre>
          {result.kind === "check" && result.exitCode !== 0 && (
            <Button
              disabled={busy}
              onClick={() =>
                void perform(() =>
                  sendForRepair(task.id, { source: "braid.json", ...result }),
                )
              }
            >
              {tr("projectHooks.fix")}
            </Button>
          )}
        </details>
      )}
      <Dialog.Root
        open={!!pending}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
      >
        <Dialog.Content size="sm">
          <Dialog.Title>{tr("projectHooks.review")}</Dialog.Title>
          <Dialog.Description>{task.cwd}</Dialog.Description>
          <pre className="project-output">{pending?.setupCommand}</pre>
          <code className="project-hash">
            braid.json · SHA-256 {pending?.sha256}
          </code>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPending(null)}>
              {tr("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => pending && run("setup", pending)}
            >
              {tr("projectHooks.run")}
            </Button>
          </DialogFooter>
        </Dialog.Content>
      </Dialog.Root>
    </div>
  );
}
