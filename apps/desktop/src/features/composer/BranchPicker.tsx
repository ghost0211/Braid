import type { GitBranchList, Workspace } from "@braid/protocol-ts";
import {
  Check,
  ChevronLeft,
  GitBranch,
  LoaderCircle,
  Plus,
  Search,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Button, Popover, Tooltip, toast } from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { promptError } from "./prompt";

export interface BranchPickerProps {
  workspace: Workspace;
  worktree: boolean;
  baseBranch: string | null;
  onBaseBranchChange: (branch: string | null) => void;
  disabled?: boolean;
}

/**
 * Git branch trigger + floating search/checkout/create-branch popover for NewTaskView.
 * Visual layout follows `docs/ui/ref-branch-picker.png`, using only `tokens.css` variables.
 */
export function BranchPicker({
  workspace,
  worktree,
  baseBranch,
  onBaseBranchChange,
  disabled = false,
}: BranchPickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"list" | "create">("list");
  const [branchList, setBranchList] = useState<GitBranchList | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [search, setSearch] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [error, setError] = useState("");
  const [highlightIndex, setHighlightIndex] = useState(0);
  const listboxId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const latestWorkspaceIdRef = useRef(workspace.id);
  latestWorkspaceIdRef.current = workspace.id;

  const loadBranches = useCallback(async (workspaceId: string) => {
    setLoading(true);
    try {
      const next = await api.workspaceGitBranches(workspaceId);
      if (latestWorkspaceIdRef.current !== workspaceId) return;
      setBranchList(next);
      setError("");
    } catch (failure) {
      if (latestWorkspaceIdRef.current !== workspaceId) return;
      setError(promptError(failure));
    } finally {
      if (latestWorkspaceIdRef.current === workspaceId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    setBranchList(null);
    setOpen(false);
    setMode("list");
    setSearch("");
    setNewBranch("");
    setError("");
    void loadBranches(workspace.id);
  }, [workspace.id, loadBranches]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      if (mode === "create") {
        createInputRef.current?.focus();
      } else {
        searchInputRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, mode]);

  const currentBranch = branchList?.current ?? null;
  const detachedLabel = branchList?.detachedHead
    ? `HEAD@${branchList.detachedHead}`
    : null;
  const effectiveBranch = worktree
    ? (baseBranch ?? currentBranch ?? detachedLabel)
    : (currentBranch ?? detachedLabel);
  const displayLabel = effectiveBranch ?? (loading ? "…" : "HEAD");

  const filteredBranches = (branchList?.branches ?? []).filter((branch) => {
    const q = search.trim().toLowerCase();
    return !q || branch.toLowerCase().includes(q);
  });
  const activeBranchName = worktree
    ? (baseBranch ?? currentBranch)
    : currentBranch;
  const safeHighlightIndex =
    filteredBranches.length === 0
      ? -1
      : Math.min(Math.max(highlightIndex, 0), filteredBranches.length - 1);
  const activeOptionId =
    safeHighlightIndex >= 0
      ? `${listboxId}-opt-${safeHighlightIndex}`
      : undefined;

  useEffect(() => {
    if (!open || mode !== "list") return;
    if (search.trim()) {
      setHighlightIndex(0);
      return;
    }
    const branches = branchList?.branches ?? [];
    const target = worktree
      ? (baseBranch ?? branchList?.current)
      : branchList?.current;
    const found = target ? branches.indexOf(target) : -1;
    setHighlightIndex(Math.max(found, 0));
  }, [open, mode, search, branchList, worktree, baseBranch]);

  useEffect(() => {
    if (!open || mode !== "list" || safeHighlightIndex < 0) return;
    const branch = filteredBranches[safeHighlightIndex];
    if (!branch) return;
    optionRefs.current.get(branch)?.scrollIntoView?.({ block: "nearest" });
  }, [open, mode, safeHighlightIndex, filteredBranches]);

  function handleListKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredBranches.length > 0) {
        setHighlightIndex((current) => {
          const base =
            current < 0 || current >= filteredBranches.length ? -1 : current;
          return (base + 1) % filteredBranches.length;
        });
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredBranches.length > 0) {
        setHighlightIndex((current) => {
          const base =
            current < 0 || current >= filteredBranches.length ? 0 : current;
          return (base - 1 + filteredBranches.length) % filteredBranches.length;
        });
      }
      return;
    }
    if (event.key === "Home" && filteredBranches.length > 0) {
      event.preventDefault();
      setHighlightIndex(0);
      return;
    }
    if (event.key === "End" && filteredBranches.length > 0) {
      event.preventDefault();
      setHighlightIndex(filteredBranches.length - 1);
      return;
    }
    if (event.key === "Enter" && safeHighlightIndex >= 0) {
      const target = filteredBranches[safeHighlightIndex];
      if (target) {
        event.preventDefault();
        void handleSelectBranch(target);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      setMode("list");
      setSearch("");
      setError("");
      void loadBranches(workspace.id);
    } else {
      setMode("list");
      setError("");
    }
  }

  async function handleSelectBranch(branch: string) {
    if (submitting) return;
    setError("");

    if (worktree) {
      onBaseBranchChange(branch);
      setOpen(false);
      toast(t("composer.branch.worktreeBaseToast", { branch }), "info");
      return;
    }

    if (branch === branchList?.current) {
      setOpen(false);
      return;
    }

    setSubmitting(true);
    try {
      const updated = await api.workspaceGitCheckout(
        workspace.id,
        branch,
        false,
      );
      if (latestWorkspaceIdRef.current !== workspace.id) return;
      setBranchList(updated);
      setOpen(false);
      toast(t("composer.branch.switchedToast", { branch }));
    } catch (failure) {
      if (latestWorkspaceIdRef.current !== workspace.id) return;
      const msg = promptError(failure);
      setError(msg);
      toast(t("composer.branch.switchFailed", { error: msg }), "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCreateBranch() {
    const trimmed = newBranch.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const updated = await api.workspaceGitCheckout(
        workspace.id,
        trimmed,
        true,
      );
      if (latestWorkspaceIdRef.current !== workspace.id) return;
      setBranchList(updated);
      if (worktree) {
        onBaseBranchChange(trimmed);
      }
      setNewBranch("");
      setMode("list");
      setOpen(false);
      toast(
        worktree
          ? t("composer.branch.createdWorktreeToast", { branch: trimmed })
          : t("composer.branch.createdToast", { branch: trimmed }),
      );
    } catch (failure) {
      if (latestWorkspaceIdRef.current !== workspace.id) return;
      const msg = promptError(failure);
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  const tooltipContent = worktree
    ? t("composer.branch.tooltipWorktree", { branch: displayLabel })
    : branchList?.isDirty
      ? t("composer.branch.tooltipDirty", { branch: displayLabel })
      : t("composer.branch.tooltipClean", { branch: displayLabel });

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Tooltip content={tooltipContent} side="top">
        <Popover.Trigger asChild>
          <button
            type="button"
            className="prompt-ghost-trigger prompt-branch-trigger"
            data-worktree-base={worktree ? "true" : undefined}
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-controls={open && mode === "list" ? listboxId : undefined}
            aria-label={
              worktree
                ? t("composer.branch.ariaWorktree", { branch: displayLabel })
                : t("composer.branch.ariaCurrent", { branch: displayLabel })
            }
            disabled={disabled}
          >
            <GitBranch size={13} aria-hidden="true" />
            <span className="prompt-branch-label">
              {worktree
                ? t("composer.branch.basePrefix", { branch: displayLabel })
                : displayLabel}
            </span>
            {branchList?.isDirty && !worktree && (
              <span className="prompt-branch-dirty-dot" aria-hidden="true" />
            )}
          </button>
        </Popover.Trigger>
      </Tooltip>

      <Popover.Content
        align="start"
        side="top"
        sideOffset={8}
        className="branch-picker-popover"
        onEscapeKeyDown={(event) => {
          if (mode === "create") {
            event.preventDefault();
            setMode("list");
            setError("");
          }
        }}
      >
        {mode === "list" ? (
          <div className="branch-picker-panel">
            {worktree && (
              <div className="branch-picker-worktree-hint" role="status">
                {t("composer.branch.worktreeHintBefore")}
                <code>{displayLabel}</code>
                {t("composer.branch.worktreeHintAfter")}
              </div>
            )}

            <div className="branch-picker-search-row">
              <Search
                size={14}
                className="branch-picker-search-icon"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                className="branch-picker-search-input"
                placeholder={t("composer.branch.searchPlaceholder", {
                  name: workspace.name,
                })}
                aria-label={t("composer.branch.searchPlaceholder", {
                  name: workspace.name,
                })}
                aria-autocomplete="list"
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setHighlightIndex(0);
                }}
                onKeyDown={handleListKeyDown}
                disabled={submitting}
              />
              {(loading || submitting) && (
                <LoaderCircle
                  size={13}
                  className="branch-picker-spinner"
                  aria-hidden="true"
                />
              )}
            </div>

            <div className="branch-picker-section-title">
              {worktree
                ? t("composer.branch.sectionBase")
                : t("composer.branch.sectionBranch")}
            </div>

            <div
              id={listboxId}
              className="branch-picker-list"
              role="listbox"
              aria-label={t("composer.branch.localBranchesAria")}
              onKeyDown={handleListKeyDown}
            >
              {filteredBranches.length > 0 ? (
                filteredBranches.map((branch, index) => {
                  const isActive = branch === activeBranchName;
                  const isHighlighted = index === safeHighlightIndex;
                  return (
                    <button
                      key={branch}
                      id={`${listboxId}-opt-${index}`}
                      ref={(node) => {
                        if (node) optionRefs.current.set(branch, node);
                        else optionRefs.current.delete(branch);
                      }}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className="branch-picker-option"
                      data-active={isActive || undefined}
                      data-highlighted={isHighlighted || undefined}
                      disabled={submitting}
                      onMouseEnter={() => setHighlightIndex(index)}
                      onClick={() => void handleSelectBranch(branch)}
                    >
                      <GitBranch
                        size={13}
                        className="branch-picker-option-icon"
                        aria-hidden="true"
                      />
                      <span className="branch-picker-option-name">
                        {branch}
                      </span>
                      {worktree && branch === currentBranch && !isActive && (
                        <span className="branch-picker-option-tag">
                          {t("composer.branch.currentTag")}
                        </span>
                      )}
                      {isActive && (
                        <Check
                          size={14}
                          className="branch-picker-check"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })
              ) : (
                <div className="branch-picker-empty" role="status">
                  {loading
                    ? t("composer.branch.loading")
                    : t("composer.branch.empty")}
                </div>
              )}
            </div>

            {error && (
              <div className="branch-picker-error" role="alert">
                {error}
              </div>
            )}

            <div className="branch-picker-footer">
              <button
                type="button"
                className="branch-picker-create-trigger"
                disabled={submitting}
                onClick={() => {
                  setError("");
                  setMode("create");
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>{t("composer.branch.createTrigger")}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="branch-picker-create-panel">
            <div className="branch-picker-create-head">
              <button
                type="button"
                className="composer-model-back"
                disabled={submitting}
                onClick={() => {
                  setMode("list");
                  setError("");
                }}
              >
                <ChevronLeft size={14} aria-hidden="true" />
                <span>{t("common.back")}</span>
              </button>
              <span className="branch-picker-create-title">
                {t("composer.branch.createTitle")}
              </span>
            </div>

            <div className="branch-picker-create-body">
              <input
                ref={createInputRef}
                type="text"
                className="branch-picker-create-input"
                placeholder={t("composer.branch.createPlaceholder")}
                aria-label={t("composer.branch.newBranchAria")}
                value={newBranch}
                disabled={submitting}
                onChange={(event) => {
                  setNewBranch(event.target.value);
                  if (error) setError("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleCreateBranch();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setMode("list");
                    setError("");
                  }
                }}
              />
              {error && (
                <div className="branch-picker-error" role="alert">
                  {error}
                </div>
              )}
              <div className="branch-picker-create-actions">
                <Button
                  variant="ghost"
                  disabled={submitting}
                  onClick={() => {
                    setMode("list");
                    setError("");
                  }}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={!newBranch.trim() || submitting}
                  onClick={() => void handleCreateBranch()}
                >
                  {submitting
                    ? t("composer.branch.creating")
                    : t("composer.branch.createAndCheckout")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
