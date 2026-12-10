import type { Comparison, Task } from "@braid/protocol-ts";
import { Plus, Search, Trash2, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  IconButton,
  ProviderDot,
  ScrollArea,
  toast,
} from "../../components/ui";
import { t, useT } from "../../i18n";
import { useCompareStore } from "../../stores/compare";
import { useTasksStore } from "../../stores/tasks";
import { useUiStore } from "../../stores/ui";
import {
  isScratchWorkspace,
  useWorkspacesStore,
} from "../../stores/workspaces";
import "./compare.css";

export function comparisonBadgeState(
  comparison: Comparison,
  tasksById: ReadonlyMap<string, Task>,
): {
  state: "running" | "approval" | "deciding" | "adopted" | "discarded";
  label: string;
} {
  if (comparison.status === "adopted") {
    return { state: "adopted", label: t("compare.badge.adopted") };
  }
  if (comparison.status === "discarded") {
    return { state: "discarded", label: t("compare.badge.discarded") };
  }
  const tasks = comparison.entries
    .map((entry) => tasksById.get(entry.taskId))
    .filter((task): task is Task => Boolean(task));
  if (tasks.some((task) => task.status === "awaitingApproval")) {
    return { state: "approval", label: t("compare.badge.approval") };
  }
  if (
    tasks.some(
      (task) => task.status === "running" || task.status === "starting",
    )
  ) {
    return { state: "running", label: t("compare.badge.running") };
  }
  return { state: "deciding", label: t("compare.badge.deciding") };
}

/** Left sidebar rendered when `view === "compare"`, mirroring ScheduleSidebar layout. */
export function CompareSidebar() {
  const tr = useT();
  const comparisons = useCompareStore((state) => state.comparisons);
  const removeComparison = useCompareStore((state) => state.remove);
  const tasks = useTasksStore((state) => state.tasks);
  const workspaces = useWorkspacesStore((state) => state.workspaces);

  const selectedComparisonId = useUiStore(
    (state) => state.selectedComparisonId,
  );
  const selectComparison = useUiStore((state) => state.selectComparison);
  const openNewCompare = useUiStore((state) => state.openNewCompare);

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Comparison | null>(null);
  const [deleteTasks, setDeleteTasks] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const tasksById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );
  const workspacesById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws])),
    [workspaces],
  );

  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    if (!keyword) return comparisons;
    return comparisons.filter(
      (item) =>
        item.title.toLocaleLowerCase().includes(keyword) ||
        item.promptPreview.toLocaleLowerCase().includes(keyword),
    );
  }, [comparisons, query]);

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await removeComparison(deleteTarget.id, deleteTasks);
      toast(tr("compare.deletedToast"));
      setDeleteTarget(null);
      setDeleteTasks(false);
    } catch (error) {
      reportError(error);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <aside
      id="braid-compare-sidebar"
      className="sidebar compare-sidebar"
      aria-label={tr("compare.sidebarAria")}
    >
      <div className="compare-sidebar-head">
        <button
          type="button"
          className="compare-sidebar-title"
          onClick={() => openNewCompare()}
        >
          {tr("compare.title")}
        </button>
        <IconButton
          label={tr("compare.searchAria")}
          className="compare-sidebar-icon-btn"
          data-active={searchOpen || Boolean(query) || undefined}
          onClick={() => {
            setSearchOpen((prev) => {
              const next = !prev;
              if (next) {
                window.setTimeout(() => searchRef.current?.focus(), 0);
              } else {
                setQuery("");
              }
              return next;
            });
          }}
        >
          <Search size={14} aria-hidden="true" />
        </IconButton>
      </div>

      {searchOpen && (
        <div className="compare-sidebar-search-wrap">
          <div className="compare-sidebar-search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              className="compare-sidebar-search-input"
              aria-label={tr("compare.searchAria")}
              placeholder={tr("compare.searchPlaceholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  if (query) setQuery("");
                  else setSearchOpen(false);
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="compare-sidebar-search-clear"
                aria-label={tr("common.clearSearch")}
                title={tr("common.clearSearch")}
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      <button
        type="button"
        className="compare-sidebar-create"
        onClick={() => openNewCompare()}
      >
        <Plus size={15} aria-hidden="true" />
        <span>{tr("compare.new")}</span>
      </button>

      <ScrollArea className="compare-sidebar-list">
        <div className="compare-sidebar-items">
          {filtered.length === 0 ? (
            <p className="compare-sidebar-empty">
              {comparisons.length === 0
                ? tr("compare.empty")
                : tr("compare.emptyFiltered")}
            </p>
          ) : (
            filtered.map((item) => {
              const selected = item.id === selectedComparisonId;
              const badge = comparisonBadgeState(item, tasksById);
              const workspaceName = isScratchWorkspace(item.workspaceId)
                ? tr("compare.textOnlyShort")
                : (workspacesById.get(item.workspaceId)?.name ??
                  tr("compare.projectFallback"));
              return (
                <div
                  key={item.id}
                  className="compare-sidebar-row"
                  data-selected={selected || undefined}
                >
                  <button
                    type="button"
                    className="compare-sidebar-item"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => selectComparison(item.id)}
                  >
                    <div className="compare-sidebar-item-top">
                      <span
                        className="compare-sidebar-item-title"
                        title={item.title}
                      >
                        {item.title}
                      </span>
                      <span
                        className="compare-status-badge"
                        data-state={badge.state}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <div className="compare-sidebar-item-meta">
                      <span className="compare-sidebar-item-ws">
                        {workspaceName}
                      </span>
                      <span
                        className="compare-sidebar-dots"
                        title={tr("compare.candidatesCount", {
                          count: item.entries.length,
                        })}
                      >
                        {item.entries.map((entry) => {
                          const task = tasksById.get(entry.taskId);
                          return (
                            <ProviderDot
                              key={entry.taskId}
                              provider={task?.provider ?? "mock"}
                            />
                          );
                        })}
                      </span>
                    </div>
                  </button>

                  <IconButton
                    label={tr("compare.deleteAria", { title: item.title })}
                    className="compare-sidebar-delete"
                    onClick={() => {
                      setDeleteTasks(false);
                      setDeleteTarget(item);
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </IconButton>
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>

      <Dialog.Root
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(null);
            setDeleteTasks(false);
          }
        }}
      >
        <Dialog.Content className="compare-dialog">
          <Dialog.Title className="ui-dialog-title">
            {tr("compare.deleteTitle")}
          </Dialog.Title>
          <Dialog.Description className="ui-dialog-description">
            {tr("compare.deleteDesc", { title: deleteTarget?.title ?? "" })}
          </Dialog.Description>

          {deleteTarget && deleteTarget.entries.length > 0 && (
            <div className="compare-dialog-checks">
              <label className="compare-dialog-check">
                <input
                  type="checkbox"
                  checked={deleteTasks}
                  disabled={deleting}
                  onChange={(event) => setDeleteTasks(event.target.checked)}
                />
                <span>
                  {tr("compare.deleteWithTasks", {
                    count: deleteTarget.entries.length,
                  })}
                </span>
              </label>
            </div>
          )}

          <div className="compare-dialog-actions">
            <Button
              variant="ghost"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              {tr("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? tr("compare.deleting") : tr("common.confirmDelete")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </aside>
  );
}
