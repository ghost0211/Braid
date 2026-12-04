import type { SlashCommand, WorkspaceId } from "@braid/protocol-ts";
import clsx from "clsx";
import {
  ArrowUp,
  File as FileIcon,
  Image,
  Paperclip,
  Square,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Chip, IconButton, Textarea } from "../../components/ui";
import { useSettingsStore } from "../../stores/settings";
import { droppedFilePath, readImage } from "./attachments";
import {
  fileMention,
  findFileMentions,
  hasPrompt,
  type ImageAttachment,
  type PromptDraft,
  promptError,
} from "./prompt";
import { type Suggestion, suggestionAt, useSuggestions } from "./suggestions";

interface PromptEditorProps {
  draft: PromptDraft;
  update: (change: (draft: PromptDraft) => PromptDraft) => void;
  workspaceId: WorkspaceId;
  imageSupport: boolean;
  commands?: readonly SlashCommand[];
  kind: "task" | "new" | "edit";
  label: string;
  placeholder?: string;
  submitLabel: string;
  disabled?: boolean;
  readOnly?: boolean;
  controls?: ReactNode;
  onSubmit: (draft: PromptDraft, keepOpen: boolean) => void;
  onStop?: () => void;
}

const noCommands: readonly SlashCommand[] = [];

function isFileDrag(event: DragEvent) {
  return event.dataTransfer?.types.includes("Files");
}

export function PromptEditor({
  draft,
  update,
  workspaceId,
  imageSupport,
  commands = noCommands,
  kind,
  label,
  placeholder,
  submitLabel,
  disabled,
  readOnly,
  controls,
  onSubmit,
  onStop,
}: PromptEditorProps) {
  const enterToSend = useSettingsStore((state) => state.settings.enterToSend);
  const editor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const nextSelection = useRef<number>(null);
  const picker = useRef<HTMLInputElement>(null);
  const pendingFiles = useRef(0);
  const [fileCount, setFileCount] = useState(0);
  const [notice, setNotice] = useState("");
  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [composing, setComposing] = useState(false);
  const listId = useId();
  const noticeId = useId();
  const trigger =
    focused && !dismissed && !readOnly && !composing
      ? suggestionAt(draft.text, caret)
      : null;
  const { options, pending, error } = useSuggestions(
    workspaceId,
    trigger,
    commands,
  );
  const expanded = Boolean(
    trigger && (trigger.kind === "file" || commands.length),
  );
  const selected = options[highlight] ? highlight : 0;
  const mentions = findFileMentions(draft.text).filter(
    ({ start }) =>
      !(expanded && trigger?.kind === "file" && trigger.start === start),
  );
  const incompatibleImages = !imageSupport && draft.images.length > 0;
  const feedback =
    notice ||
    (incompatibleImages ? "当前 Provider 不支持图片，请移除图片附件。" : "");

  useEffect(() => {
    if (kind !== "task") input.current?.focus();
  }, [kind]);

  useEffect(() => {
    if (expanded && options.length)
      document
        .getElementById(`${listId}-${selected}`)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [expanded, listId, selected, options.length]);

  async function addFiles(files: File[]) {
    if (!files.length || readOnly) return;
    pendingFiles.current += 1;
    setFileCount(pendingFiles.current);
    const results = await Promise.allSettled(
      files.map(async (file) => {
        if (!file.type.startsWith("image/"))
          return { path: await droppedFilePath(workspaceId, file) };
        if (!imageSupport) throw new Error("当前 Provider 不支持图片附件。");
        return { image: await readImage(file) };
      }),
    );
    const paths: string[] = [];
    const images: ImageAttachment[] = [];
    const errors = new Set<string>();
    for (const result of results) {
      if (result.status === "rejected") errors.add(promptError(result.reason));
      else if (result.value.image) images.push(result.value.image);
      else paths.push(fileMention(result.value.path));
    }
    if (paths.length || images.length) {
      update(({ text, images: previous }) => ({
        text: paths.length
          ? `${text}${text && !/\s$/.test(text) ? " " : ""}${paths.join(" ")} `
          : text,
        images: [...previous, ...images],
      }));
    }
    setNotice([...errors].join(" "));
    pendingFiles.current -= 1;
    setFileCount(pendingFiles.current);
  }

  const addDroppedFiles = useRef(addFiles);
  useLayoutEffect(() => {
    addDroppedFiles.current = addFiles;
    if (nextSelection.current !== null) {
      input.current?.focus();
      input.current?.setSelectionRange(
        nextSelection.current,
        nextSelection.current,
      );
      nextSelection.current = null;
    }
  });

  useEffect(() => {
    const box = editor.current;
    if (!box) return;
    const conversation =
      kind === "task"
        ? box.closest("main")?.querySelector(".conversation-content")
        : null;
    function dragOver(event: Event) {
      if (isFileDrag(event as DragEvent)) event.preventDefault();
    }
    function drop(event: Event) {
      const transfer = (event as DragEvent).dataTransfer;
      if (!transfer || !isFileDrag(event as DragEvent)) return;
      event.preventDefault();
      if (transfer.files.length)
        void addDroppedFiles.current(Array.from(transfer.files));
    }
    box.addEventListener("dragover", dragOver);
    box.addEventListener("drop", drop);
    conversation?.addEventListener("dragover", dragOver);
    conversation?.addEventListener("drop", drop);
    return () => {
      box.removeEventListener("dragover", dragOver);
      box.removeEventListener("drop", drop);
      conversation?.removeEventListener("dragover", dragOver);
      conversation?.removeEventListener("drop", drop);
    };
  }, [kind]);

  function syncCaret(next: number) {
    if (next !== caret) {
      setCaret(next);
      setDismissed(false);
      setHighlight(0);
    }
  }

  function choose(option: Suggestion) {
    if (!trigger || !input.current) return;
    const suffix = draft.text.slice(trigger.end);
    const trailingSpace = !/^[\s)\]}>，。！？、；：）》,!?;:]/.test(suffix);
    const replacement = option.value + (trailingSpace ? " " : "");
    const position =
      trigger.start + replacement.length + (/^[\t ]/.test(suffix) ? 1 : 0);
    nextSelection.current = position;
    update((current) => ({
      ...current,
      text:
        current.text.slice(0, trigger.start) +
        replacement +
        current.text.slice(trigger.end),
    }));
    setDismissed(true);
    setCaret(position);
  }

  function submit(keepOpen = false) {
    if (
      disabled ||
      readOnly ||
      incompatibleImages ||
      pendingFiles.current ||
      !hasPrompt(draft)
    )
      return;
    setDismissed(true);
    setNotice("");
    onSubmit(draft, keepOpen);
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing)
      return;
    const modified =
      event.ctrlKey || event.altKey || event.metaKey || event.shiftKey;
    if (!modified && expanded) {
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(true);
        return;
      }
      if (
        options.length &&
        (event.key === "ArrowDown" || event.key === "ArrowUp")
      ) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setHighlight((selected + step + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" && options[selected]) {
        event.preventDefault();
        if (!event.repeat) choose(options[selected]);
        return;
      }
    }
    if (event.key !== "Enter" || event.altKey) return;
    const shortcut = event.ctrlKey || event.metaKey;
    if (!shortcut && event.shiftKey === enterToSend) return;
    event.preventDefault();
    if (!event.repeat && !(expanded && pending && !shortcut))
      submit(kind === "new" && shortcut);
  }

  return (
    <div
      className={clsx("prompt-editor", `prompt-editor--${kind}`)}
      ref={editor}
    >
      {(mentions.length > 0 || draft.images.length > 0) && (
        <div className="prompt-attachments">
          {mentions.map(({ path, start, end }) => (
            <Chip key={start} className="prompt-attachment" title={path}>
              <FileIcon size={13} /> <span>{path.split("/").at(-1)}</span>
              <IconButton
                label={`移除引用 ${path}`}
                disabled={readOnly}
                onClick={() =>
                  update((current) => ({
                    ...current,
                    text:
                      current.text.slice(0, start) + current.text.slice(end),
                  }))
                }
              >
                <X size={13} />
              </IconButton>
            </Chip>
          ))}
          {draft.images.map(({ id, name }) => (
            <Chip key={id} className="prompt-attachment" title={name}>
              <Image size={13} /> <span>{name}</span>
              <IconButton
                label={`移除图片 ${name}`}
                disabled={readOnly}
                onClick={() => {
                  setNotice("");
                  update((current) => ({
                    ...current,
                    images: current.images.filter((image) => image.id !== id),
                  }));
                }}
              >
                <X size={13} />
              </IconButton>
            </Chip>
          ))}
        </div>
      )}
      <Textarea
        ref={input}
        className="prompt-input"
        data-braid-composer-input={kind === "edit" ? undefined : ""}
        aria-label={label}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={
          expanded && options[selected] ? `${listId}-${selected}` : undefined
        }
        aria-describedby={feedback ? noticeId : undefined}
        aria-autocomplete="list"
        rows={Math.min(12, draft.text.split("\n").length)}
        placeholder={placeholder}
        value={draft.text}
        readOnly={readOnly}
        onFocus={(event) => {
          setFocused(true);
          syncCaret(event.currentTarget.selectionStart);
        }}
        onBlur={() => setFocused(false)}
        onSelect={(event) => syncCaret(event.currentTarget.selectionStart)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onChange={(event) => {
          const { value, selectionStart } = event.currentTarget;
          update((current) => ({ ...current, text: value }));
          setCaret(selectionStart);
          setDismissed(false);
          setHighlight(0);
        }}
        onKeyDown={keyDown}
        onPaste={(event) => {
          const images = Array.from(event.clipboardData.files).filter((file) =>
            file.type.startsWith("image/"),
          );
          if (!images.length) return;
          if (!event.clipboardData.getData("text/plain"))
            event.preventDefault();
          void addFiles(images);
        }}
      />
      {(feedback || fileCount > 0) && (
        <div className="prompt-feedback" role="status" id={noticeId}>
          {feedback || "正在读取附件…"}
        </div>
      )}
      <div className="prompt-toolbar">
        <div className="prompt-controls">{controls}</div>
        <input
          ref={picker}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            void addFiles(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = "";
          }}
        />
        <IconButton
          label="添加图片"
          disabled={readOnly}
          onClick={() => {
            if (imageSupport) picker.current?.click();
            else setNotice("当前 Provider 不支持图片附件。");
          }}
        >
          <Paperclip size={16} />
        </IconButton>
        {onStop ? (
          <IconButton
            label="停止"
            variant="danger"
            data-braid-stop=""
            onClick={onStop}
          >
            <Square size={14} fill="currentColor" />
          </IconButton>
        ) : (
          <IconButton
            label={submitLabel}
            variant="primary"
            disabled={
              disabled ||
              readOnly ||
              incompatibleImages ||
              fileCount > 0 ||
              !hasPrompt(draft)
            }
            onClick={() => submit()}
          >
            <ArrowUp size={16} />
          </IconButton>
        )}
      </div>
      {expanded && (
        <div className="prompt-suggestions">
          <div
            id={listId}
            role="listbox"
            aria-label={trigger?.kind === "file" ? "工作区文件" : "可用命令"}
          >
            {options.map((option, index) => (
              <button
                key={option.value}
                id={`${listId}-${index}`}
                type="button"
                role="option"
                aria-selected={index === selected}
                tabIndex={-1}
                onPointerDown={(event) => event.preventDefault()}
                onPointerMove={() => setHighlight(index)}
                onClick={() => choose(option)}
              >
                <span>{option.label}</span>
                {option.detail && <small>{option.detail}</small>}
              </button>
            ))}
          </div>
          {!options.length && (
            <div className="prompt-suggestion-status" role="status">
              {pending
                ? "搜索中…"
                : (error ??
                  (trigger?.kind === "file"
                    ? "没有匹配的文件"
                    : "没有匹配的命令"))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
