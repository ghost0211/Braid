import type {
  GitHubCheckLogResult,
  GitHubPrStatus,
  Task,
} from "@braid/protocol-ts";
import { GitPullRequest, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  DialogFooter,
  IconButton,
  Input,
  Switch,
  Textarea,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { openExternalPreviewUrl } from "../preview/url";
import { sendForRepair } from "./ProjectScriptsBar";

const failed = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

/** The only path to a remote write is the affirmative button in this dialog. */
function PublishDialog({
  task,
  status,
  action,
  onClose,
}: {
  task: Task;
  status: GitHubPrStatus;
  action: "push" | "create";
  onClose: (refresh: boolean) => void;
}) {
  const tr = useT();
  const [title, setTitle] = useState(task.title);
  const [base, setBase] = useState(task.worktree?.baseBranch || "main");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const target = status.target;
  if (!target) return null;
  const push = action === "push";
  async function submit() {
    if (!target || busy) return;
    setBusy(true);
    try {
      if (push) {
        const result = await api.taskGitPush(task.id, target);
        toast(tr("github.pushed", { branch: result.branch }));
      } else {
        const result = await api.taskGithubCreatePr(task.id, {
          target,
          base: base.trim(),
          title: title.trim(),
          body,
          draft,
        });
        toast(tr("github.created", { url: result.url }));
      }
      onClose(true);
    } catch (error) {
      reportError(error);
      setBusy(false);
    }
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose(false);
      }}
    >
      <Dialog.Content size="md">
        <Dialog.Title>
          {tr(push ? "github.push" : "github.create")}
        </Dialog.Title>
        <Dialog.Description className="project-hash">
          origin · github.com/{target.repository} · {target.branch} · HEAD{" "}
          {target.head.slice(0, 12)}
        </Dialog.Description>
        {push ? (
          <>
            <p>{tr("github.commits")}</p>
            <pre className="project-output">
              {status.commits.join("\n") || tr("github.noCommits")}
            </pre>
          </>
        ) : (
          <div className="project-pr-form">
            <label htmlFor="project-pr-base">
              {tr("github.base")}
              <Input
                id="project-pr-base"
                value={base}
                onChange={(e) => setBase(e.target.value)}
              />
            </label>
            <label htmlFor="project-pr-title">
              {tr("github.title")}
              <Input
                id="project-pr-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label htmlFor="project-pr-body">
              {tr("github.body")}
              <Textarea
                id="project-pr-body"
                rows={5}
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
            <div className="project-row">
              <Switch
                aria-label={tr("github.draft")}
                checked={draft}
                onCheckedChange={setDraft}
              />
              {tr("github.draft")}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => onClose(false)}
          >
            {tr("common.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={
              busy ||
              (!push &&
                (!title.trim() ||
                  !base.trim() ||
                  base.trim() === target.branch))
            }
            onClick={() => void submit()}
          >
            {tr(push ? "github.pushConfirm" : "github.createConfirm")}
          </Button>
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Local CLI status with explicit refresh and on-demand log retrieval. */
export function GitHubPrPanel({ task }: { task: Task }) {
  const tr = useT();
  const [status, setStatus] = useState<GitHubPrStatus>();
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const [action, setAction] = useState<"push" | "create" | null>(null);
  const [log, setLog] = useState<
    (GitHubCheckLogResult & { runId: string; check: string }) | null
  >(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void revision;
    let active = true;
    setUnavailable(false);
    setStatus(undefined);
    setLog(null);
    void api
      .taskGithubStatus(task.id)
      .then((value) => {
        if (active) setStatus(value);
      })
      .catch(() => {
        if (active) setUnavailable(true);
      });
    return () => {
      active = false;
    };
  }, [task.id, revision]);

  async function perform(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }
  const target = status?.target;
  const ready = status?.availability === "ready";
  const available = ready || status?.availability === "noPr";
  const refresh = () => setRevision((v) => v + 1);
  return (
    <div className="project-hooks">
      <div className="project-row">
        <GitPullRequest size={14} aria-hidden="true" />
        {ready && status ? (
          <Button
            className="project-pr-link"
            variant="ghost"
            title={status.title}
            onClick={() =>
              void openExternalPreviewUrl(status.url).catch(reportError)
            }
          >
            #{status.number} {status.title}
          </Button>
        ) : (
          <span className="project-hint">
            {tr(
              status
                ? `github.${status.availability}`
                : unavailable
                  ? "github.unavailable"
                  : "github.loading",
            )}
          </span>
        )}
        {target && available && (
          <>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setAction("push")}
            >
              {tr("github.push")}
            </Button>
            {status?.state !== "OPEN" && (
              <Button disabled={busy} onClick={() => setAction("create")}>
                {tr("github.create")}
              </Button>
            )}
          </>
        )}
        <IconButton
          label={tr("github.refresh")}
          disabled={busy || (!status && !unavailable)}
          onClick={refresh}
        >
          <RefreshCw size={13} />
        </IconButton>
      </div>
      {ready && status && target && (
        <details>
          <summary
            data-failed={status.checks.some((c) => failed.has(c.status))}
          >
            {[
              status.state,
              status.draft && tr("github.draft"),
              status.reviewDecision,
              `CI ${status.checks.filter((c) => c.status === "SUCCESS").length}/${status.checks.length}`,
              status.comments.length > 0 &&
                tr("github.reviews", { count: status.comments.length }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </summary>
          {status.checks.map(({ name, status: state, runId }, index) => (
            <div
              className="project-row"
              // biome-ignore lint/suspicious/noArrayIndexKey: multiple jobs may have identical names in one static rollup
              key={index}
              data-failed={failed.has(state)}
            >
              <span>
                {name} · {state}
              </span>
              {failed.has(state) && runId && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void perform(async () => {
                      setLog(null);
                      const result = await api.taskGithubCheckLog(
                        task.id,
                        target,
                        runId,
                      );
                      setLog({ ...result, runId, check: name });
                    })
                  }
                >
                  {tr("github.log")}
                </Button>
              )}
            </div>
          ))}
          {log && (
            <>
              <strong>
                {log.check} · #{log.runId}
              </strong>{" "}
              {log.truncated && tr("projectHooks.tail")}
              <pre className="project-output">
                {log.output || tr("github.noLog")}
              </pre>
              {log.output && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void perform(() =>
                      sendForRepair(task.id, {
                        source: "GitHub Actions",
                        pr: status.url,
                        ...log,
                      }),
                    )
                  }
                >
                  {tr("github.fix")}
                </Button>
              )}
            </>
          )}
          {!status.reviewsAvailable && <p>{tr("github.noReviews")}</p>}
          {status.comments.length > 0 && (
            <>
              {status.comments.map((comment, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: immutable review snapshot
                <p key={index}>
                  <strong>{comment.author}</strong> · {comment.path}
                  {comment.line ? `:${comment.line}` : ""}
                  <br />
                  {comment.body}
                </p>
              ))}
              <Button
                disabled={busy}
                onClick={() =>
                  void perform(() =>
                    sendForRepair(task.id, {
                      source: "GitHub review",
                      pr: status.url,
                      comments: status.comments,
                    }),
                  )
                }
              >
                {tr("github.respond")}
              </Button>
            </>
          )}
        </details>
      )}
      {action && status && (
        <PublishDialog
          task={task}
          status={status}
          action={action}
          onClose={(changed) => {
            setAction(null);
            if (changed) refresh();
          }}
        />
      )}
    </div>
  );
}
