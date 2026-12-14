import { ChevronDown, ChevronUp, X } from "lucide-react";
import type { KeyboardEvent, RefObject } from "react";
import { useT } from "../../i18n";

export interface ConversationFindBarProps {
  /** Current (raw) input value. */
  query: string;
  /** Whether the `Aa` toggle is enabled. */
  caseSensitive: boolean;
  /** Total number of matches in the loaded transcript. */
  matchCount: number;
  /** Zero-based index of the selected match; only meaningful when `matchCount > 0`. */
  activeIndex: number;
  /** Input ref owned by `ConversationView` so `Ctrl+F` can focus/select it. */
  inputRef: RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
}

/**
 * Floating in-conversation find bar that replaces the WebView2 native page
 * find. It is positioned over the transcript (no layout shift) so virtualized
 * history stays fully searchable.
 */
export function ConversationFindBar({
  query,
  caseSensitive,
  matchCount,
  activeIndex,
  inputRef,
  onQueryChange,
  onToggleCaseSensitive,
  onNext,
  onPrevious,
  onClose,
}: ConversationFindBarProps) {
  const tr = useT();
  const hasMatches = matchCount > 0;
  const position = hasMatches ? Math.min(activeIndex, matchCount - 1) + 1 : 0;
  const countText = `${position} / ${matchCount}`;

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) onPrevious();
      else onNext();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: floating in-conversation bar is not a page-level search landmark
    <div
      className="conversation-find-bar"
      role="search"
      aria-label={tr("conversation.find.aria")}
      data-testid="conversation-find-bar"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <input
        ref={inputRef}
        type="text"
        className="conversation-find-input"
        value={query}
        placeholder={tr("conversation.find.placeholder")}
        aria-label={tr("conversation.find.inputAria")}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <span
        className="conversation-find-count"
        role="status"
        aria-live="polite"
        title={tr("conversation.find.countTitle", {
          index: position,
          total: matchCount,
        })}
        data-empty={hasMatches ? undefined : "true"}
        data-testid="conversation-find-count"
      >
        {countText}
      </span>
      <button
        type="button"
        className="conversation-find-toggle"
        aria-label={tr("conversation.find.matchCase")}
        aria-pressed={caseSensitive}
        title={tr("conversation.find.matchCase")}
        onClick={onToggleCaseSensitive}
      >
        Aa
      </button>
      <button
        type="button"
        className="conversation-find-step"
        aria-label={tr("conversation.find.previous")}
        title={tr("conversation.find.previous")}
        disabled={!hasMatches}
        onClick={onPrevious}
      >
        <ChevronUp size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="conversation-find-step"
        aria-label={tr("conversation.find.next")}
        title={tr("conversation.find.next")}
        disabled={!hasMatches}
        onClick={onNext}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="conversation-find-step"
        aria-label={tr("conversation.find.close")}
        title={tr("conversation.find.close")}
        onClick={onClose}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
