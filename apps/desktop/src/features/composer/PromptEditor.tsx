import type { SlashCommand, WorkspaceId } from "@braid/protocol-ts";
import clsx from "clsx";
import {
  ArrowUp,
  AtSign,
  File as FileIcon,
  Image,
  LoaderCircle,
  Plus,
  Square,
  Star,
  X,
  Zap,
} from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Chip,
  Dialog,
  DropdownMenu,
  IconButton,
  Textarea,
  Tooltip,
} from "../../components/ui";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import {
  droppedFilePath,
  fileAttachment,
  listenForNativeDrop,
  pickFilePaths,
  readImage,
  readNativeAttachment,
} from "./attachments";
import {
  type FileAttachment,
  hasPrompt,
  type ImageAttachment,
  type PromptDraft,
  promptError,
} from "./prompt";
import { type Suggestion, suggestionAt, useSuggestions } from "./suggestions";
import "../changes/agent-inventory.css";

interface PromptEditorProps {
  draft: PromptDraft;
  update: (change: (draft: PromptDraft) => PromptDraft) => void;
  workspaceId: WorkspaceId | null;
  cwd?: string;
  imageSupport: boolean;
  commands?: readonly SlashCommand[];
  commandsPending?: boolean;
  /** Prompt history ordered oldest -> newest (latest item at the end) for ArrowUp/ArrowDown navigation. */
  history?: readonly string[];
  /** Scope identifier (e.g. taskId or draftId); changing it resets history navigation state. */
  historyKey?: string;
  onEditLatest?: () => void;
  onCancel?: () => void;
  kind: "task" | "new" | "edit";
  label: string;
  placeholder?: string;
  submitLabel: string;
  disabled?: boolean;
  sending?: boolean;
  readOnly?: boolean;
  controls?: ReactNode;
  leftControls?: ReactNode;
  rightControls?: ReactNode;
  onSubmit: (draft: PromptDraft, keepOpen: boolean) => void;
  onSteer?: () => void;
  onStop?: () => void;
}

type PreviewImage = Pick<ImageAttachment, "mimeType" | "dataBase64">;

/** A thumbnail and its keyboard-accessible full-size image preview. */
export function ImageAttachmentPreview({
  image,
  name,
}: {
  image: PreviewImage;
  name: string;
}) {
  const t = useT();
  const src = `data:${image.mimeType};base64,${image.dataBase64}`;
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className="prompt-image-thumbnail"
          aria-label={t("composer.editor.previewImageAria", { name })}
          title={name}
        >
          <img src={src} alt="" />
        </button>
      </Dialog.Trigger>
      <Dialog.Content
        className="prompt-image-preview"
        aria-describedby={undefined}
      >
        <Dialog.Title>{name}</Dialog.Title>
        <img src={src} alt={name} />
      </Dialog.Content>
    </Dialog.Root>
  );
}

const noCommands: readonly SlashCommand[] = [];

function isFileDrag(event: DragEvent) {
  return event.dataTransfer?.types.includes("Files");
}

export function PromptEditor({
  draft,
  update,
  workspaceId,
  cwd,
  imageSupport,
  commands = noCommands,
  commandsPending = false,
  history,
  historyKey,
  onEditLatest,
  onCancel,
  kind,
  label,
  placeholder,
  submitLabel,
  disabled,
  sending,
  readOnly,
  controls,
  leftControls,
  rightControls,
  onSubmit,
  onSteer,
  onStop,
}: PromptEditorProps) {
  const t = useT();
  const enterToSend = useSettingsStore((state) => state.settings.enterToSend);
  const editor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const nextSelection = useRef<number>(null);
  const historyNav = useRef<{ index: number | null; stash: string }>({
    index: null,
    stash: "",
  });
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
  const isScratch = isScratchWorkspace(workspaceId);
  const workspace = useWorkspacesStore((state) =>
    state.workspaces.find((item) => item.id === workspaceId),
  );
  const workspacePath = workspace?.path;
  const isRemoteWorkspace = Boolean(workspace?.sshHostId);
  const attachmentRoot = isScratch ? undefined : (cwd ?? workspacePath);
  const localAttachmentRoot =
    isScratch || isRemoteWorkspace ? undefined : attachmentRoot;
  const trigger =
    focused && !dismissed && !readOnly && !composing
      ? suggestionAt(draft.text, caret)
      : null;
  const { options, pending, error } = useSuggestions(
    workspaceId,
    trigger,
    commands,
  );
  const effectivePending =
    trigger?.kind === "command"
      ? Boolean(commandsPending && commands.length === 0)
      : pending;
  const expanded = Boolean(
    trigger &&
      ((trigger.kind === "file" && !isScratch) ||
        (trigger.kind === "command" &&
          (commands.length > 0 || commandsPending))),
  );
  const selected = options[highlight] ? highlight : 0;
  const incompatibleImages = !imageSupport && draft.images.length > 0;
  const feedback =
    notice ||
    (incompatibleImages ? t("composer.editor.imagesUnsupported") : "");

  const resetHistoryNav = () => {
    historyNav.current = { index: null, stash: "" };
  };

  useEffect(() => {
    if (kind !== "task") input.current?.focus();
  }, [kind]);

  useEffect(() => {
    void historyKey;
    historyNav.current = { index: null, stash: "" };
  }, [historyKey]);

  useEffect(() => {
    if (expanded && options.length)
      document
        .getElementById(`${listId}-${selected}`)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [expanded, listId, selected, options.length]);

  function appendAttachments(
    files: FileAttachment[],
    images: ImageAttachment[] = [],
    remove?: { start: number; end: number },
  ) {
    if (!files.length && !images.length) return;
    update((current) => {
      const paths = new Set(current.files?.map(({ path }) => path));
      const added = files.filter(({ path }) => {
        if (paths.has(path)) return false;
        paths.add(path);
        return true;
      });
      return {
        ...current,
        text: remove
          ? current.text.slice(0, remove.start) + current.text.slice(remove.end)
          : current.text,
        images: [...current.images, ...images],
        files: [...(current.files ?? []), ...added],
      };
    });
  }

  async function addPickedFiles() {
    if (readOnly) return;
    pendingFiles.current += 1;
    setFileCount(pendingFiles.current);
    try {
      const paths = await pickFilePaths();
      appendAttachments(
        paths.map((path) => fileAttachment(path, localAttachmentRoot, "local")),
      );
      setNotice("");
    } catch (failure) {
      setNotice(
        t("composer.editor.addFileFailed", { error: promptError(failure) }),
      );
    } finally {
      pendingFiles.current -= 1;
      setFileCount(pendingFiles.current);
    }
  }

  async function addFiles(files: (File | string)[]) {
    if (!files.length || readOnly) return;
    pendingFiles.current += 1;
    setFileCount(pendingFiles.current);
    const results = await Promise.allSettled(
      files.map(async (file) => {
        if (typeof file === "string")
          return readNativeAttachment(file, imageSupport, localAttachmentRoot);
        if (!file.type.startsWith("image/")) {
          if (isScratch || !workspaceId) {
            throw new Error(t("composer.editor.pickLocalFileHint"));
          }
          return {
            file: fileAttachment(
              await droppedFilePath(workspaceId, file),
              undefined,
              "local",
            ),
          };
        }
        if (!imageSupport)
          throw new Error(t("composer.editor.imagesUnsupportedShort"));
        return { image: await readImage(file) };
      }),
    );
    const attachments: FileAttachment[] = [];
    const images: ImageAttachment[] = [];
    const errors = new Set<string>();
    for (const result of results) {
      if (result.status === "rejected") errors.add(promptError(result.reason));
      else if (result.value.image) images.push(result.value.image);
      else attachments.push(result.value.file);
    }
    appendAttachments(attachments, images);
    setNotice([...errors].join(" "));
    pendingFiles.current -= 1;
    setFileCount(pendingFiles.current);
  }

  function insertFileTrigger() {
    if (readOnly || isScratch) return;
    resetHistoryNav();
    const position = input.current?.selectionStart ?? draft.text.length;
    const before = draft.text.slice(0, position);
    const after = draft.text.slice(position);
    const prefix = before && !/[\s([{（【]$/.test(before) ? " @" : "@";
    const nextPos = position + prefix.length;
    nextSelection.current = nextPos;
    update((current) => ({
      ...current,
      text: `${before}${prefix}${after}`,
    }));
    setCaret(nextPos);
    setFocused(true);
    setDismissed(false);
    setHighlight(0);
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
        : kind === "new"
          ? box.closest(".new-task-view")
          : null;
    function dragOver(event: Event) {
      if (isFileDrag(event as DragEvent)) event.preventDefault();
    }
    function drop(event: Event) {
      const transfer = (event as DragEvent).dataTransfer;
      if (!transfer || !isFileDrag(event as DragEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      if (transfer.files.length)
        void addDroppedFiles.current(Array.from(transfer.files));
    }
    const unlisten = listenForNativeDrop(
      () => [box, conversation],
      (paths) => void addDroppedFiles.current(paths),
    );
    box.addEventListener("dragover", dragOver);
    box.addEventListener("drop", drop);
    conversation?.addEventListener("dragover", dragOver);
    conversation?.addEventListener("drop", drop);
    return () => {
      unlisten();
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
    resetHistoryNav();
    if (trigger.kind === "file") {
      nextSelection.current = trigger.start;
      appendAttachments(
        [fileAttachment(option.value, attachmentRoot, "workspace")],
        [],
        trigger,
      );
      setDismissed(true);
      setCaret(trigger.start);
      return;
    }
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
    resetHistoryNav();
    setDismissed(true);
    setNotice("");
    onSubmit(draft, keepOpen);
  }

  function steer() {
    if (!onSteer || steerDisabled) return;
    resetHistoryNav();
    setDismissed(true);
    setNotice("");
    onSteer();
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing)
      return;
    if (
      onEditLatest &&
      !disabled &&
      !readOnly &&
      event.key === "ArrowUp" &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      if (!event.repeat) onEditLatest();
      return;
    }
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
      if ((event.key === "Enter" || event.key === "Tab") && options[selected]) {
        event.preventDefault();
        if (!event.repeat) choose(options[selected]);
        return;
      }
    }
    if (!modified && !expanded && onCancel && event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) onCancel();
      return;
    }
    if (
      !modified &&
      !expanded &&
      !readOnly &&
      history &&
      history.length > 0 &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      const target = event.currentTarget;
      const selStart = target.selectionStart ?? 0;
      const selEnd = target.selectionEnd ?? 0;
      const text = draft.text;
      if (selStart === selEnd) {
        if (
          event.key === "ArrowUp" &&
          !text.slice(0, selStart).includes("\n")
        ) {
          event.preventDefault();
          const nav = historyNav.current;
          let nextIndex: number;
          if (nav.index === null) {
            nav.stash = text;
            nextIndex = history.length - 1;
          } else {
            nextIndex = Math.max(
              0,
              Math.min(nav.index, history.length - 1) - 1,
            );
          }
          nav.index = nextIndex;
          const entry = history[nextIndex];
          nextSelection.current = 0;
          setCaret(0);
          setDismissed(true);
          update((current) => ({ ...current, text: entry }));
          return;
        }
        if (
          event.key === "ArrowDown" &&
          historyNav.current.index !== null &&
          !text.slice(selEnd).includes("\n")
        ) {
          event.preventDefault();
          const nav = historyNav.current;
          const currentIndex = nav.index ?? history.length - 1;
          if (currentIndex < history.length - 1) {
            const nextIndex = currentIndex + 1;
            nav.index = nextIndex;
            const entry = history[nextIndex];
            const endPos = entry.length;
            nextSelection.current = endPos;
            setCaret(endPos);
            setDismissed(true);
            update((current) => ({ ...current, text: entry }));
          } else {
            const restored = nav.stash;
            resetHistoryNav();
            const endPos = restored.length;
            nextSelection.current = endPos;
            setCaret(endPos);
            setDismissed(true);
            update((current) => ({ ...current, text: restored }));
          }
          return;
        }
      }
    }
    if (event.key !== "Enter" || event.altKey) return;
    const shortcut = event.ctrlKey || event.metaKey;
    if (!shortcut && event.shiftKey === enterToSend) return;
    event.preventDefault();
    if (shortcut && !event.shiftKey && onSteer) {
      if (!event.repeat && !steerDisabled) steer();
      return;
    }
    if (!event.repeat && !(expanded && effectivePending && !shortcut))
      submit(kind === "new" && shortcut);
  }

  const submitDisabled =
    disabled ||
    readOnly ||
    incompatibleImages ||
    fileCount > 0 ||
    !hasPrompt(draft);

  const steerDisabled =
    submitDisabled ||
    draft.images.length > 0 ||
    Boolean(draft.files?.length) ||
    draft.text.trimStart().startsWith("/");

  return (
    <div
      className={clsx("prompt-editor", `prompt-editor--${kind}`)}
      ref={editor}
    >
      <span className="prompt-editor-fx" aria-hidden="true" />
      {(draft.images.length > 0 || Boolean(draft.files?.length)) && (
        <div className="prompt-attachments">
          {draft.files?.map(({ id, path, name }) => (
            <Chip key={id} className="prompt-attachment" title={path}>
              <FileIcon size={12} aria-hidden="true" /> <span>{name}</span>
              <IconButton
                label={t("composer.editor.removeFileAria", { name })}
                disabled={readOnly}
                onClick={() =>
                  update((current) => ({
                    ...current,
                    files: current.files?.filter((file) => file.id !== id),
                  }))
                }
              >
                <X size={12} aria-hidden="true" />
              </IconButton>
            </Chip>
          ))}
          {draft.images.map((image) => (
            <div key={image.id} className="prompt-image-attachment">
              <ImageAttachmentPreview image={image} name={image.name} />
              <IconButton
                className="prompt-image-remove"
                label={t("composer.editor.removeImageAria", {
                  name: image.name,
                })}
                disabled={readOnly}
                onClick={() => {
                  setNotice("");
                  update((current) => ({
                    ...current,
                    images: current.images.filter(({ id }) => id !== image.id),
                  }));
                }}
              >
                <X size={12} aria-hidden="true" />
              </IconButton>
            </div>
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
          if (readOnly) return;
          resetHistoryNav();
          const { value, selectionStart } = event.currentTarget;
          update((current) => ({ ...current, text: value }));
          setCaret(selectionStart);
          setDismissed(false);
          setHighlight(0);
        }}
        onKeyDown={keyDown}
        onPaste={(event) => {
          if (readOnly) return;
          resetHistoryNav();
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
          {feedback || t("composer.editor.readingAttachments")}
        </div>
      )}
      <div className="prompt-toolbar">
        <div className="prompt-toolbar-left">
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
          <DropdownMenu.Root>
            <Tooltip content={t("composer.editor.attachTooltip")} side="top">
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className="prompt-plus-btn"
                  aria-label={t("composer.editor.attachAria")}
                  disabled={readOnly}
                >
                  <Plus size={16} aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
            </Tooltip>
            <DropdownMenu.Content align="start" side="top" sideOffset={8}>
              <DropdownMenu.Item
                className="ui-menu-item"
                onSelect={() => {
                  if (imageSupport) picker.current?.click();
                  else setNotice(t("composer.editor.imagesUnsupportedShort"));
                }}
              >
                <Image size={14} aria-hidden="true" />
                {t("composer.editor.addImage")}
              </DropdownMenu.Item>
              <DropdownMenu.Item
                className="ui-menu-item"
                onSelect={() => void addPickedFiles()}
              >
                <FileIcon size={14} aria-hidden="true" />
                {t("composer.editor.addFile")}
              </DropdownMenu.Item>
              {!isScratch && (
                <DropdownMenu.Item
                  className="ui-menu-item"
                  onSelect={insertFileTrigger}
                >
                  <AtSign size={14} aria-hidden="true" />
                  {t("composer.editor.refWorkspaceFile")}
                </DropdownMenu.Item>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
          {leftControls ?? controls}
        </div>

        <div className="prompt-toolbar-right">
          {rightControls}
          {onSteer && (
            <Tooltip content={t("composer.task.steerHint")} side="top">
              <button
                type="button"
                className="prompt-plus-btn"
                aria-label={t("composer.task.steer")}
                disabled={steerDisabled}
                onClick={steer}
              >
                <Zap size={15} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
          {onStop ? (
            <Tooltip content={t("composer.editor.stopRunning")} side="top">
              <button
                type="button"
                className="prompt-send-btn prompt-send-btn--stop"
                aria-label={t("common.stop")}
                data-braid-stop=""
                onClick={onStop}
              >
                <Square size={11} fill="currentColor" aria-hidden="true" />
              </button>
            </Tooltip>
          ) : (
            <Tooltip content={submitLabel} side="top">
              <button
                type="button"
                className="prompt-send-btn"
                aria-label={submitLabel}
                aria-busy={sending || undefined}
                disabled={submitDisabled}
                onClick={() => submit()}
              >
                {sending ? (
                  <LoaderCircle
                    size={15}
                    className="prompt-send-spinner"
                    aria-hidden="true"
                  />
                ) : (
                  <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
                )}
              </button>
            </Tooltip>
          )}
        </div>
      </div>
      {expanded && (
        <div className="prompt-suggestions">
          <div
            id={listId}
            role="listbox"
            aria-label={
              trigger?.kind === "file"
                ? t("composer.editor.workspaceFilesAria")
                : t("composer.editor.commandsAria")
            }
          >
            {options.map((option, index) => {
              const showGroupHeader =
                option.group !== undefined &&
                option.group !== options[index - 1]?.group;
              return (
                <Fragment key={option.value}>
                  {showGroupHeader && option.group && (
                    <div
                      className="prompt-suggestion-group"
                      role="presentation"
                    >
                      {t(`inventory.group.${option.group}`)}
                    </div>
                  )}
                  <button
                    id={`${listId}-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === selected}
                    tabIndex={-1}
                    onPointerDown={(event) => event.preventDefault()}
                    onPointerMove={() => setHighlight(index)}
                    onClick={() => choose(option)}
                  >
                    <span className="prompt-suggestion-head">
                      <span className="prompt-suggestion-label">
                        {option.label}
                      </span>
                      {option.inputHint && (
                        <code className="prompt-suggestion-hint">
                          {option.inputHint}
                        </code>
                      )}
                      {option.category && (
                        <span
                          className="prompt-suggestion-badge"
                          data-category={option.category}
                        >
                          {t(`inventory.category.${option.category}`)}
                        </span>
                      )}
                      {option.favorite && (
                        <Star
                          size={11}
                          className="prompt-suggestion-fav"
                          fill="currentColor"
                          aria-hidden="true"
                        />
                      )}
                    </span>
                    {option.detail && <small>{option.detail}</small>}
                  </button>
                </Fragment>
              );
            })}
          </div>
          {!options.length && (
            <div className="prompt-suggestion-status" role="status">
              {effectivePending
                ? trigger?.kind === "command"
                  ? t("composer.editor.loadingCommands")
                  : t("composer.editor.searching")
                : (error ??
                  (trigger?.kind === "file"
                    ? t("composer.editor.noMatchingFiles")
                    : t("composer.editor.noMatchingCommands")))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
