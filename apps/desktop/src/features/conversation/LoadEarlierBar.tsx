import { ChevronUp, LoaderCircle } from "lucide-react";
import { useT } from "../../i18n";

export interface LoadEarlierBarProps {
  /** Whether an older page is currently being fetched and prepended. */
  loading: boolean;
  /** Requests one earlier page; the caller anchors the viewport around the insert. */
  onLoadEarlier: () => void;
}

/** Top-of-transcript affordance for incrementally loading older history pages. */
export function LoadEarlierBar({
  loading,
  onLoadEarlier,
}: LoadEarlierBarProps) {
  const tr = useT();
  return (
    <div className="load-earlier-bar" data-testid="load-earlier-bar">
      <button
        type="button"
        className="load-earlier-button"
        disabled={loading}
        onClick={onLoadEarlier}
      >
        {loading ? (
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
        ) : (
          <ChevronUp size={14} aria-hidden="true" />
        )}
        <span>
          {loading
            ? tr("conversation.historyPaging.loadingEarlier")
            : tr("conversation.historyPaging.loadEarlier")}
        </span>
      </button>
    </div>
  );
}
