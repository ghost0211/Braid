import type { ScheduledTask } from "@braid/protocol-ts";
import {
  Check,
  LayoutGrid,
  ListFilter,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  ContextMenu,
  Dialog,
  DropdownMenu,
  IconButton,
  ScrollArea,
  toast,
} from "../../components/ui";
import { type MessageKey, useI18n } from "../../i18n";
import { useSchedulesStore } from "../../stores/schedules";
import { useUiStore } from "../../stores/ui";
import { formatNextRunRelative, formatRepeatSummary } from "./templates";
import "./schedules.css";

type ScheduleFilterMode = "all" | "enabled" | "paused";

const filterLabelKeys: Record<ScheduleFilterMode, MessageKey> = {
  all: "common.all",
  enabled: "common.enabled",
  paused: "common.paused",
};

function statusDotState(
  schedule: ScheduledTask,
  running: boolean,
): "running" | "failed" | "enabled" | "paused" {
  if (running || schedule.lastRunStatus === "running") return "running";
  if (schedule.lastRunStatus === "failed") return "failed";
  return schedule.enabled ? "enabled" : "paused";
}

/** Codex-style left sidebar for scheduled tasks rendered when view === "schedules". */
export function ScheduleSidebar() {
  const { locale, t } = useI18n();
  const schedules = useSchedulesStore((state) => state.schedules);
  const runningIds = useSchedulesStore((state) => state.runningIds);
  const updateSchedule = useSchedulesStore((state) => state.update);
  const removeSchedule = useSchedulesStore((state) => state.remove);
  const runNow = useSchedulesStore((state) => state.runNow);

  const selectedScheduleId = useUiStore((state) => state.selectedScheduleId);
  const selectSchedule = useUiStore((state) => state.selectSchedule);
  const openCreateScheduleDialog = useUiStore(
    (state) => state.openCreateScheduleDialog,
  );
  const openEditScheduleDialog = useUiStore(
    (state) => state.openEditScheduleDialog,
  );

  const [filterMode, setFilterMode] = useState<ScheduleFilterMode>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ScheduledTask | null>(null);
  const [deleting, setDeleting] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    return schedules.filter((item) => {
      if (filterMode === "enabled" && !item.enabled) return false;
      if (filterMode === "paused" && item.enabled) return false;
      if (!keyword) return true;
      return (
        item.title.toLocaleLowerCase().includes(keyword) ||
        item.prompt.toLocaleLowerCase().includes(keyword)
      );
    });
  }, [schedules, filterMode, query]);

  async function handleToggleEnabled(schedule: ScheduledTask) {
    try {
      await updateSchedule(schedule.id, { enabled: !schedule.enabled });
      toast(
        schedule.enabled
          ? t("schedules.pausedToast")
          : t("schedules.enabledToast"),
      );
    } catch (error) {
      reportError(error);
    }
  }

  async function handleRunNow(schedule: ScheduledTask) {
    try {
      selectSchedule(schedule.id);
      const run = await runNow(schedule.id);
      if (run.status === "failed") {
        toast(run.error || t("schedules.runFailed"), "error");
      } else {
        toast(t("schedules.triggeredToast", { title: schedule.title }));
      }
    } catch (error) {
      reportError(error);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await removeSchedule(deleteTarget.id);
      toast(t("schedules.deletedToast"));
      setDeleteTarget(null);
    } catch (error) {
      reportError(error);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <aside
      id="braid-schedule-sidebar"
      className="sidebar schedule-sidebar"
      aria-label={t("schedules.sidebarAria")}
    >
      <div className="schedule-sidebar-head">
        <button
          type="button"
          className="schedule-sidebar-title"
          onClick={() => selectSchedule(null)}
        >
          {t("schedules.title")}
        </button>
        <div className="schedule-sidebar-head-actions">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <IconButton
                label={t("schedules.filterAria")}
                className="schedule-sidebar-icon-btn"
                data-active={filterMode !== "all" || undefined}
              >
                <ListFilter size={14} aria-hidden="true" />
              </IconButton>
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Label className="ui-menu-label">
                {t("schedules.filterStatus")}
              </DropdownMenu.Label>
              <DropdownMenu.RadioGroup
                value={filterMode}
                onValueChange={(value) =>
                  setFilterMode(value as ScheduleFilterMode)
                }
              >
                {(["all", "enabled", "paused"] as const).map((mode) => (
                  <DropdownMenu.RadioItem
                    key={mode}
                    value={mode}
                    className="ui-menu-item ui-menu-check"
                  >
                    <DropdownMenu.ItemIndicator>
                      <Check size={13} aria-hidden="true" />
                    </DropdownMenu.ItemIndicator>
                    {t(filterLabelKeys[mode])}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Root>

          <IconButton
            label={t("schedules.searchAria")}
            className="schedule-sidebar-icon-btn"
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
      </div>

      {searchOpen && (
        <div className="schedule-sidebar-search-wrap">
          <div className="schedule-sidebar-search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              className="schedule-sidebar-search-input"
              aria-label={t("schedules.searchAria")}
              placeholder={t("schedules.searchPlaceholder")}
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
                className="schedule-sidebar-search-clear"
                aria-label={t("common.clearSearch")}
                title={t("common.clearSearch")}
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
        className="schedule-sidebar-create"
        onClick={() => openCreateScheduleDialog()}
      >
        <Plus size={15} aria-hidden="true" />
        <span>{t("sidebar.newSchedule")}</span>
      </button>

      {filterMode !== "all" && (
        <div className="schedule-sidebar-filter-pill" role="status">
          <span>
            {t("schedules.filterPill", {
              label: t(filterLabelKeys[filterMode]),
            })}
          </span>
          <button
            type="button"
            className="schedule-sidebar-filter-reset"
            onClick={() => setFilterMode("all")}
          >
            {t("common.reset")}
          </button>
        </div>
      )}

      <ScrollArea className="schedule-sidebar-list">
        <div className="schedule-sidebar-items">
          {filtered.length === 0 ? (
            <p className="schedule-sidebar-empty">
              {schedules.length === 0
                ? t("schedules.emptyNone")
                : t("schedules.emptyFiltered")}
            </p>
          ) : (
            filtered.map((schedule) => {
              const selected = selectedScheduleId === schedule.id;
              const running = Boolean(runningIds[schedule.id]);
              const repeatText = formatRepeatSummary(schedule, locale);
              const metaText = schedule.enabled
                ? `${repeatText} · ${formatNextRunRelative(schedule.nextRunAt, locale)}`
                : `${repeatText} · ${t("common.paused")}`;

              return (
                <ContextMenu.Root key={schedule.id}>
                  <ContextMenu.Trigger asChild>
                    <div
                      className="schedule-sidebar-row"
                      data-selected={selected || undefined}
                      data-enabled={schedule.enabled}
                    >
                      <button
                        type="button"
                        className="schedule-sidebar-item"
                        aria-current={selected ? "true" : undefined}
                        onClick={() => selectSchedule(schedule.id)}
                      >
                        {(() => {
                          const dotState = statusDotState(schedule, running);
                          const dotLabel =
                            dotState === "running"
                              ? t("status.task.running")
                              : dotState === "failed"
                                ? t("status.task.failed")
                                : dotState === "enabled"
                                  ? t("common.enabled")
                                  : t("common.paused");
                          return (
                            <>
                              <span
                                className="schedule-status-dot"
                                data-state={dotState}
                                title={dotLabel}
                                aria-hidden="true"
                              >
                                {dotState === "failed" ? (
                                  <X
                                    size={10}
                                    strokeWidth={2.4}
                                    aria-hidden="true"
                                  />
                                ) : dotState === "paused" ? (
                                  <Pause size={9} aria-hidden="true" />
                                ) : (
                                  <span aria-hidden="true" />
                                )}
                              </span>
                              <span className="schedule-sidebar-item-body">
                                <span className="schedule-sidebar-item-title">
                                  {schedule.title}
                                </span>
                                <span className="schedule-sidebar-item-meta">
                                  {metaText}
                                </span>
                                <span className="sr-only">{dotLabel}</span>
                              </span>
                            </>
                          );
                        })()}
                      </button>

                      <DropdownMenu.Root>
                        <DropdownMenu.Trigger asChild>
                          <IconButton
                            label={t("schedules.actionsAria", {
                              title: schedule.title,
                            })}
                            className="schedule-sidebar-row-menu"
                          >
                            <MoreHorizontal size={14} aria-hidden="true" />
                          </IconButton>
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Content align="end">
                          <DropdownMenu.Item
                            onSelect={() => void handleToggleEnabled(schedule)}
                          >
                            {schedule.enabled ? (
                              <Pause size={13} aria-hidden="true" />
                            ) : (
                              <Play size={13} aria-hidden="true" />
                            )}
                            <span>
                              {schedule.enabled
                                ? t("common.pause")
                                : t("common.enable")}
                            </span>
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            disabled={running}
                            onSelect={() => void handleRunNow(schedule)}
                          >
                            <Play size={13} aria-hidden="true" />
                            <span>{t("schedules.runNow")}</span>
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            onSelect={() => openEditScheduleDialog(schedule)}
                          >
                            <Pencil size={13} aria-hidden="true" />
                            <span>{t("common.edit")}</span>
                          </DropdownMenu.Item>
                          <DropdownMenu.Separator className="ui-menu-separator" />
                          <DropdownMenu.Item
                            data-danger="true"
                            onSelect={() => setDeleteTarget(schedule)}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            <span>{t("common.delete")}</span>
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu.Root>
                    </div>
                  </ContextMenu.Trigger>

                  <ContextMenu.Content>
                    <ContextMenu.Item
                      onSelect={() => void handleToggleEnabled(schedule)}
                    >
                      {schedule.enabled ? (
                        <Pause size={13} aria-hidden="true" />
                      ) : (
                        <Play size={13} aria-hidden="true" />
                      )}
                      <span>
                        {schedule.enabled
                          ? t("common.pause")
                          : t("common.enable")}
                      </span>
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      disabled={running}
                      onSelect={() => void handleRunNow(schedule)}
                    >
                      <Play size={13} aria-hidden="true" />
                      <span>{t("schedules.runNow")}</span>
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      onSelect={() => openEditScheduleDialog(schedule)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                      <span>{t("common.edit")}</span>
                    </ContextMenu.Item>
                    <ContextMenu.Separator className="ui-menu-separator" />
                    <ContextMenu.Item
                      data-danger="true"
                      onSelect={() => setDeleteTarget(schedule)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      <span>{t("common.delete")}</span>
                    </ContextMenu.Item>
                  </ContextMenu.Content>
                </ContextMenu.Root>
              );
            })
          )}
        </div>
      </ScrollArea>

      <div className="schedule-sidebar-footer">
        <button
          type="button"
          className="schedule-sidebar-home-btn"
          data-active={selectedScheduleId === null || undefined}
          onClick={() => selectSchedule(null)}
        >
          <LayoutGrid size={14} aria-hidden="true" />
          <span>{t("schedules.templatesButton")}</span>
        </button>
      </div>

      <Dialog.Root
        open={Boolean(deleteTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeleteTarget(null);
        }}
      >
        <Dialog.Content aria-describedby={undefined}>
          <Dialog.Title asChild>
            <h2>{t("schedules.deleteTitle")}</h2>
          </Dialog.Title>
          <p>
            {t("schedules.deleteDesc", { title: deleteTarget?.title ?? "" })}
          </p>
          <div className="dialog-actions">
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? t("common.deleting") : t("common.confirmDelete")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </aside>
  );
}
