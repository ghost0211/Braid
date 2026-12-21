import type { Task } from "@braid/protocol-ts";
import { LoaderCircle, MessageCircleQuestion } from "lucide-react";
import { create } from "zustand";
import { Button, IconButton, Popover, Textarea } from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useTasksStore } from "../../stores/tasks";
import "./side-question.css";

interface Exchange {
  draft: string;
  pending?: boolean;
  answer?: string;
  error?: string;
}

// Keep only the latest exchange in memory so switching tasks doesn't lose a pending reply.
const useExchanges = create<Partial<Record<string, Exchange>>>(() => ({}));
useTasksStore.subscribe(({ tasks }, previous) => {
  if (tasks === previous.tasks) return;
  const exchanges = useExchanges.getState();
  const ids = Object.keys(exchanges);
  if (!ids.length) return;
  const live = new Set(tasks.map((task) => task.id));
  if (ids.some((id) => !live.has(id)))
    useExchanges.setState(
      Object.fromEntries(
        ids.filter((id) => live.has(id)).map((id) => [id, exchanges[id]]),
      ),
      true,
    );
});

function clearExchange(id: string) {
  useExchanges.setState((current) => {
    if (!(id in current)) return current;
    const next = { ...current };
    delete next[id];
    return next;
  }, true);
}

/** A single independent exchange against MiniMax's last settled conversation boundary. */
export function SideQuestion({ task }: { task: Task }) {
  const tr = useT();
  const id = task.id;
  const state = useExchanges((s) => s[id]);
  const draft = state?.draft ?? "";
  const live = Boolean(
    !task.archived &&
      task.providerSessionId &&
      ["idle", "running", "awaitingApproval"].includes(task.status),
  );
  const canAsk = live && !state?.pending && draft.trim().length > 0;
  const canClear = Boolean(
    !state?.pending && (draft || state?.answer || state?.error),
  );

  async function ask() {
    if (!canAsk || useExchanges.getState()[id]?.pending) return;
    const request: Exchange = { draft, pending: true };
    useExchanges.setState({ [id]: request });
    let next: Exchange;
    try {
      const answer = await api.taskSideQuestion(id, draft.trim());
      next = { draft, answer };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : null;
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : String(error);
      next = {
        draft,
        error:
          code === "not_implemented"
            ? tr("sideQuestion.unsupported")
            : code === "provider_unavailable"
              ? tr("sideQuestion.offline")
              : message.toLowerCase().includes("no settled")
                ? tr("sideQuestion.noReply")
                : message,
      };
    }
    if (useExchanges.getState()[id] === request)
      useExchanges.setState({ [id]: next });
  }

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <IconButton
          label={tr("sideQuestion.title")}
          className="conversation-head-icon"
        >
          {state?.pending ? (
            <LoaderCircle
              size={16}
              className="side-question-spin"
              aria-hidden="true"
            />
          ) : (
            <MessageCircleQuestion size={16} aria-hidden="true" />
          )}
        </IconButton>
      </Popover.Trigger>
      <Popover.Content
        align="end"
        className="side-question"
        aria-label={tr("sideQuestion.title")}
      >
        <strong>{tr("sideQuestion.title")} · /btw</strong>
        <small>{tr(live ? "sideQuestion.hint" : "sideQuestion.offline")}</small>
        <Textarea
          rows={3}
          maxLength={4096}
          value={draft}
          disabled={state?.pending}
          aria-label={tr("sideQuestion.question")}
          onChange={(event) =>
            useExchanges.setState({
              [id]: {
                ...state,
                draft: event.target.value,
                error: undefined,
              },
            })
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void ask();
            }
          }}
        />
        {state?.error && <div role="alert">{state.error}</div>}
        {state?.answer && <div role="status">{state.answer}</div>}
        <footer>
          <Button
            variant="ghost"
            disabled={!canClear}
            onClick={() => clearExchange(id)}
          >
            {tr("common.clear")}
          </Button>
          <Button
            variant="primary"
            disabled={!canAsk}
            onClick={() => void ask()}
          >
            {tr(state?.pending ? "sideQuestion.pending" : "sideQuestion.send")}
          </Button>
        </footer>
      </Popover.Content>
    </Popover.Root>
  );
}
