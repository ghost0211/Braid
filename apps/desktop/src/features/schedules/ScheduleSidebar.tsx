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
import { useSchedulesStore } from "../../stores/schedules";
import { useUiStore } from "../../stores/ui";
import { formatNextRunRelative, formatRepeatSummary } from "./templates";
import "./schedules.css";

type ScheduleFilterMode = "all" | "enabled" | "paused";

const filterLabels: Record<ScheduleFilterMode, string> = {
  all: "全部",
  enabled: "已启用",
  paused: "已暂停",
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
      toast(schedule.enabled ? "已暂停定时任务" : "已启用定时任务");
    } catch (error) {
      reportError(error);
    }
  }

  async function handleRunNow(schedule: ScheduledTask) {
    try {
      selectSchedule(schedule.id);
      const run = await runNow(schedule.id);
      if (run.status === "failed") {
        toast(run.error || "执行失败", "error");
      } else {
        toast(`已触发「${schedule.title}」`);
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
      toast("已删除定时任务");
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
      aria-label="定时任务侧栏"
    >
      <div className="schedule-sidebar-head">
        <button
          type="button"
          className="schedule-sidebar-title"
          onClick={() => selectSchedule(null)}
        >
          定时任务
        </button>
        <div className="schedule-sidebar-head-actions">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <IconButton
                label="筛选定时任务"
                className="schedule-sidebar-icon-btn"
                data-active={filterMode !== "all" || undefined}
              >
                <ListFilter size={14} />
              </IconButton>
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Label className="ui-menu-label">
                状态筛选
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
                      <Check size={13} />
                    </DropdownMenu.ItemIndicator>
                    {filterLabels[mode]}
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Root>

          <IconButton
            label="搜索定时任务"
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
            <Search size={14} />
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
              aria-label="搜索定时任务"
              placeholder="搜索标题或说明…"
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
                aria-label="清空搜索"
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
        <span>新建任务</span>
      </button>

      {filterMode !== "all" && (
        <div className="schedule-sidebar-filter-pill" role="status">
          <span>筛选：{filterLabels[filterMode]}</span>
          <button
            type="button"
            className="schedule-sidebar-filter-reset"
            onClick={() => setFilterMode("all")}
          >
            重置
          </button>
        </div>
      )}

      <ScrollArea className="schedule-sidebar-list">
        <div className="schedule-sidebar-items">
          {filtered.length === 0 ? (
            <p className="schedule-sidebar-empty">
              {schedules.length === 0
                ? "暂无任何定时任务"
                : "没有匹配的定时任务"}
            </p>
          ) : (
            filtered.map((schedule) => {
              const selected = selectedScheduleId === schedule.id;
              const running = Boolean(runningIds[schedule.id]);
              const repeatText = formatRepeatSummary(schedule);
              const metaText = schedule.enabled
                ? `${repeatText} · ${formatNextRunRelative(schedule.nextRunAt)}`
                : `${repeatText} · 已暂停`;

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
                        <span
                          className="schedule-status-dot"
                          data-state={statusDotState(schedule, running)}
                          aria-hidden="true"
                        />
                        <span className="schedule-sidebar-item-body">
                          <span className="schedule-sidebar-item-title">
                            {schedule.title}
                          </span>
                          <span className="schedule-sidebar-item-meta">
                            {metaText}
                          </span>
                        </span>
                      </button>

                      <DropdownMenu.Root>
                        <DropdownMenu.Trigger asChild>
                          <IconButton
                            label={`操作 ${schedule.title}`}
                            className="schedule-sidebar-row-menu"
                          >
                            <MoreHorizontal size={14} />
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
                            <span>{schedule.enabled ? "暂停" : "启用"}</span>
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            disabled={running}
                            onSelect={() => void handleRunNow(schedule)}
                          >
                            <Play size={13} aria-hidden="true" />
                            <span>立即运行</span>
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            onSelect={() => openEditScheduleDialog(schedule)}
                          >
                            <Pencil size={13} aria-hidden="true" />
                            <span>编辑</span>
                          </DropdownMenu.Item>
                          <DropdownMenu.Separator className="ui-menu-separator" />
                          <DropdownMenu.Item
                            data-danger="true"
                            onSelect={() => setDeleteTarget(schedule)}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            <span>删除</span>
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
                      <span>{schedule.enabled ? "暂停" : "启用"}</span>
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      disabled={running}
                      onSelect={() => void handleRunNow(schedule)}
                    >
                      <Play size={13} aria-hidden="true" />
                      <span>立即运行</span>
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      onSelect={() => openEditScheduleDialog(schedule)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                      <span>编辑</span>
                    </ContextMenu.Item>
                    <ContextMenu.Separator className="ui-menu-separator" />
                    <ContextMenu.Item
                      data-danger="true"
                      onSelect={() => setDeleteTarget(schedule)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      <span>删除</span>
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
          <span>安排任务模板</span>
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
            <h2>删除定时任务</h2>
          </Dialog.Title>
          <p>
            确认删除「{deleteTarget?.title}
            」？删除后将停止后续自动调度并清除关联运行历史，但不会删除已生成的历史对话。
          </p>
          <div className="dialog-actions">
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? "删除中…" : "确认删除"}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </aside>
  );
}
