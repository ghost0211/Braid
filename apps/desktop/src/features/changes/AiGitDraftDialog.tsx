import type { GitDraftKind, GitDraftResult, Task } from "@braid/protocol-ts";
import { Copy, LoaderCircle, RefreshCw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogFooter,
  Input,
  Select,
  Textarea,
  toast,
} from "../../components/ui";
import { useLocale, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { copyTextToClipboard } from "../settings/provider-meta";
import "./changes.css";

type DraftLanguage = "zh-CN" | "en";

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as { message: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

function setNativeFieldValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter) {
    setter.call(element, value);
  } else {
    element.value = value;
  }
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function waitForElement<T extends Element>(
  finder: () => T | null,
  timeoutMs = 1500,
): Promise<T | null> {
  const existing = finder();
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (found: T | null) => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      clearTimeout(timer);
      resolve(found);
    };
    const observer = new MutationObserver(() => {
      const found = finder();
      if (found) finish(found);
    });
    const timer = setTimeout(() => finish(finder()), timeoutMs);
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

function findButtonByText(
  root: ParentNode,
  label: string,
): HTMLButtonElement | null {
  const target = label.trim();
  for (const button of root.querySelectorAll<HTMLButtonElement>("button")) {
    if ((button.textContent ?? "").trim() === target) {
      return button;
    }
  }
  return null;
}

async function applyDraftToExistingForm(
  task: Task,
  kind: GitDraftKind,
  title: string,
  body: string,
  labels: { commit: string; createPr: string },
): Promise<boolean> {
  if (kind === "commit") {
    let field = document.getElementById(
      `wt-commit-msg-${task.id}`,
    ) as HTMLTextAreaElement | null;
    if (!field) {
      const trigger = findButtonByText(
        document.querySelector(".worktree-bar-actions") ?? document,
        labels.commit,
      );
      if (!trigger) return false;
      trigger.click();
      field = await waitForElement(
        () =>
          document.getElementById(
            `wt-commit-msg-${task.id}`,
          ) as HTMLTextAreaElement | null,
      );
    }
    if (!field) return false;
    setNativeFieldValue(
      field,
      [title.trim(), body.trim()].filter(Boolean).join("\n\n"),
    );
    return true;
  }

  let titleField = document.getElementById(
    "project-pr-title",
  ) as HTMLInputElement | null;
  let bodyField = document.getElementById(
    "project-pr-body",
  ) as HTMLTextAreaElement | null;
  if (!titleField || !bodyField) {
    let trigger = findButtonByText(document, labels.createPr);
    if (!trigger) {
      trigger = await waitForElement(
        () => findButtonByText(document, labels.createPr),
        800,
      );
    }
    if (!trigger) return false;
    trigger.click();
    [titleField, bodyField] = await Promise.all([
      waitForElement(
        () =>
          document.getElementById(
            "project-pr-title",
          ) as HTMLInputElement | null,
      ),
      waitForElement(
        () =>
          document.getElementById(
            "project-pr-body",
          ) as HTMLTextAreaElement | null,
      ),
    ]);
  }
  if (!titleField || !bodyField) return false;
  setNativeFieldValue(titleField, title.trim());
  setNativeFieldValue(bodyField, body.trim());
  return true;
}

export interface AiGitDraftDialogProps {
  task: Task;
  kind: GitDraftKind;
  onClose: () => void;
}

/** Lightweight dialog for drafting, editing, and applying read-only Commit/PR text. */
export function AiGitDraftDialog({
  task,
  kind,
  onClose,
}: AiGitDraftDialogProps) {
  const tr = useT();
  const locale = useLocale();
  const providers = useProvidersStore((s) => s.providers);
  const [language, setLanguage] = useState<DraftLanguage>(() =>
    locale === "en" ? "en" : "zh-CN",
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<GitDraftResult | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const generate = useCallback(
    async (nextLanguage: DraftLanguage) => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      setLoading(true);
      setError(null);
      setApplyError(null);
      try {
        const draft = await api.gitDraftGenerate({
          taskId: task.id,
          kind,
          baseBranch: task.worktree?.baseBranch ?? null,
          language: nextLanguage,
        });
        if (requestId !== requestIdRef.current) return;
        setResult(draft);
        setTitle(draft.title);
        setBody(draft.body);
      } catch (err) {
        if (requestId !== requestIdRef.current) return;
        setResult(null);
        setError(errorMessage(err));
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [kind, task.id, task.worktree?.baseBranch],
  );

  useEffect(() => {
    void generate(language);
    return () => {
      requestIdRef.current += 1;
    };
  }, [generate, language]);

  const providerLabel = result?.provider
    ? (providers.find((provider) => provider.id === result.provider)
        ?.displayName ?? result.provider)
    : "";
  const badgeLabel = result
    ? result.mode === "ai"
      ? tr("changes.aiDraft.badgeAi", {
          provider: providerLabel || result.provider || "AI",
        })
      : tr("changes.aiDraft.badgeHeuristic")
    : "";

  const handleCopy = async () => {
    const text = [title.trim(), body.trim()].filter(Boolean).join("\n\n");
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (ok) {
      toast(tr("changes.aiDraft.copied"));
    } else {
      toast(tr("common.copyFailed"), "error");
    }
  };

  const handleApply = async () => {
    if (applying || loading || !result) return;
    setApplying(true);
    setApplyError(null);
    try {
      const applied = await applyDraftToExistingForm(task, kind, title, body, {
        commit: tr("worktree.commit"),
        createPr: tr("github.create"),
      });
      if (!applied) {
        setApplyError(tr("changes.aiDraft.applyFailed"));
        return;
      }
      toast(
        tr(
          kind === "commit"
            ? "changes.aiDraft.appliedCommit"
            : "changes.aiDraft.appliedPr",
        ),
      );
      onClose();
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setApplying(false);
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !applying) onClose();
      }}
    >
      <Dialog.Content size="lg" className="ai-git-draft-dialog">
        <Dialog.Title>
          {tr(
            kind === "commit"
              ? "changes.aiDraft.dialogTitleCommit"
              : "changes.aiDraft.dialogTitlePr",
          )}
        </Dialog.Title>
        <Dialog.Description>
          {tr("changes.aiDraft.description")}
        </Dialog.Description>

        <div className="ai-git-draft-toolbar">
          <label
            className="ai-git-draft-language"
            htmlFor="ai-git-draft-language"
          >
            {tr("changes.aiDraft.languageLabel")}
          </label>
          <Select
            id="ai-git-draft-language"
            label={tr("changes.aiDraft.languageLabel")}
            value={language}
            options={[
              { value: "zh-CN", label: tr("common.language.zhCN") },
              { value: "en", label: tr("common.language.en") },
            ]}
            onValueChange={(value) =>
              setLanguage(value === "en" ? "en" : "zh-CN")
            }
            disabled={loading || applying}
          />
          <Button
            variant="ghost"
            className="ai-git-draft-regenerate"
            disabled={loading || applying}
            onClick={() => void generate(language)}
          >
            {loading ? (
              <LoaderCircle size={13} className="spin" aria-hidden="true" />
            ) : (
              <RefreshCw size={13} aria-hidden="true" />
            )}
            {tr("changes.aiDraft.regenerate")}
          </Button>
        </div>

        {loading ? (
          <div className="ai-git-draft-loading" role="status">
            <LoaderCircle size={14} className="spin" aria-hidden="true" />
            <span>{tr("changes.aiDraft.loading")}</span>
          </div>
        ) : error ? (
          <div className="ai-git-draft-error" role="alert">
            <strong>{tr("changes.aiDraft.loadFailed")}</strong>
            <p>{error}</p>
            <Button onClick={() => void generate(language)}>
              {tr("changes.aiDraft.retry")}
            </Button>
          </div>
        ) : (
          <>
            <div className="ai-git-draft-meta">
              {result && (
                <span className="ai-git-draft-badge" data-mode={result.mode}>
                  <Sparkles size={11} aria-hidden="true" />
                  {badgeLabel}
                </span>
              )}
              {result && (
                <span className="ai-git-draft-file-count">
                  {tr("changes.aiDraft.fileCount", {
                    count: result.fileCount,
                  })}
                </span>
              )}
              {result?.truncatedDiff && (
                <span className="ai-git-draft-truncated" role="note">
                  {tr("changes.aiDraft.truncatedHint")}
                </span>
              )}
            </div>
            <div className="ai-git-draft-fields">
              <label htmlFor="ai-git-draft-title">
                {tr("changes.aiDraft.titleLabel")}
              </label>
              <Input
                id="ai-git-draft-title"
                value={title}
                disabled={applying}
                onChange={(event) => setTitle(event.target.value)}
              />
              <label htmlFor="ai-git-draft-body">
                {tr("changes.aiDraft.bodyLabel")}
              </label>
              <Textarea
                id="ai-git-draft-body"
                className="ai-git-draft-body"
                rows={9}
                value={body}
                disabled={applying}
                onChange={(event) => setBody(event.target.value)}
              />
            </div>
            {applyError && (
              <div className="ai-git-draft-error" role="alert">
                {applyError}
              </div>
            )}
          </>
        )}

        <DialogFooter>
          <Button variant="ghost" disabled={applying} onClick={onClose}>
            {tr("common.cancel")}
          </Button>
          {!loading && !error && result && (
            <>
              <Button
                disabled={applying || !title.trim() || !body.trim()}
                onClick={() => void handleCopy()}
              >
                <Copy size={13} aria-hidden="true" />
                {tr("changes.aiDraft.copy")}
              </Button>
              <Button
                variant="primary"
                disabled={applying || !title.trim() || !body.trim()}
                onClick={() => void handleApply()}
              >
                {applying && (
                  <LoaderCircle size={13} className="spin" aria-hidden="true" />
                )}
                {tr(
                  kind === "commit"
                    ? "changes.aiDraft.applyCommit"
                    : "changes.aiDraft.applyPr",
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </Dialog.Content>
    </Dialog.Root>
  );
}
