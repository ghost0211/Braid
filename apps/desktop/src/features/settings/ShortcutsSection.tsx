import { RotateCcw, Search } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { reportError } from "../../app/actions";
import { getCommands, subscribeCommands } from "../../app/commands";
import { normalizeKeyEventToShortcut } from "../../app/shortcuts";
import { Button, Input, Kbd } from "../../components/ui";
import { useSettingsStore } from "../../stores/settings";
import {
  buildShortcutList,
  filterShortcuts,
  findShortcutConflict,
  type ShortcutEntry,
} from "./shortcuts-data";

const groupOrder: readonly ShortcutEntry["group"][] = [
  "导航与视图",
  "任务切换",
  "会话与审批",
  "审阅",
];

const MODIFIER_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "AltGraph",
  "OS",
]);

/** Interactive searchable shortcut settings supporting custom recording, conflict detection, and reset. */
export function ShortcutsSection() {
  const commands = useSyncExternalStore(subscribeCommands, getCommands);
  const customShortcuts = useSettingsStore(
    (state) => state.settings.customShortcuts,
  );
  const save = useSettingsStore((state) => state.save);

  const [query, setQuery] = useState("");
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{
    id: string;
    message: string;
  } | null>(null);

  const allShortcuts = useMemo(
    () => buildShortcutList(commands, customShortcuts),
    [commands, customShortcuts],
  );
  const filtered = useMemo(
    () => filterShortcuts(allShortcuts, query),
    [allShortcuts, query],
  );

  const grouped = useMemo(
    () =>
      groupOrder
        .map((group) => ({
          group,
          items: filtered.filter((entry) => entry.group === group),
        }))
        .filter((section) => section.items.length > 0),
    [filtered],
  );

  const customCount = Object.keys(customShortcuts).length;

  useEffect(() => {
    if (!recordingId) return;
    const activeRecordingId = recordingId;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();

      if (
        event.key === "Escape" &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        setRecordingId(null);
        setRowError(null);
        return;
      }

      if (MODIFIER_KEYS.has(event.key)) {
        return;
      }

      const combo = normalizeKeyEventToShortcut(event);
      if (!combo) {
        setRowError({
          id: activeRecordingId,
          message:
            "快捷键须包含 Ctrl / Alt / Meta 修饰键或使用 F1–F12，不支持单独绑定 Esc / Enter / Tab / Backspace",
        });
        return;
      }

      const conflict = findShortcutConflict(
        activeRecordingId,
        combo,
        allShortcuts,
      );
      if (conflict) {
        setRowError({
          id: activeRecordingId,
          message: `快捷键 ${combo} 已被「${conflict.title}」占用`,
        });
        return;
      }

      const target = allShortcuts.find(
        (entry) => entry.id === activeRecordingId,
      );
      const next = { ...customShortcuts };
      if (
        target?.defaultShortcut &&
        combo.toLowerCase() === target.defaultShortcut.toLowerCase()
      ) {
        delete next[activeRecordingId];
      } else {
        next[activeRecordingId] = combo;
      }

      setRecordingId(null);
      setRowError(null);
      void save({ customShortcuts: next }).catch(reportError);
    }

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [recordingId, allShortcuts, customShortcuts, save]);

  const handleResetOne = (id: string) => {
    const next = { ...customShortcuts };
    delete next[id];
    if (recordingId === id) setRecordingId(null);
    if (rowError?.id === id) setRowError(null);
    void save({ customShortcuts: next }).catch(reportError);
  };

  const handleResetAll = () => {
    setRecordingId(null);
    setRowError(null);
    void save({ customShortcuts: {} }).catch(reportError);
  };

  return (
    <section
      className="settings-section"
      aria-labelledby="settings-shortcuts-h"
      data-braid-recording-shortcut={recordingId ? "true" : undefined}
    >
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="settings-shortcuts-h">快捷键</h2>
          <p>
            查看与自定义全局快捷键。点击「录制」后按下新组合键即可立即生效，内置上下文快捷键不可修改。
          </p>
        </div>
        <Button
          disabled={customCount === 0}
          onClick={handleResetAll}
          aria-label="全部恢复默认"
        >
          <RotateCcw size={13} aria-hidden="true" />
          全部恢复默认
        </Button>
      </header>

      <div className="settings-search-box">
        <Search size={14} aria-hidden="true" />
        <Input
          aria-label="搜索快捷键"
          placeholder="搜索动作、按键组合或分组，例如 Ctrl+K、审批"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {grouped.length === 0 ? (
        <p className="settings-empty-note">没有匹配的快捷键</p>
      ) : (
        <div className="shortcuts-groups">
          {grouped.map(({ group, items }) => (
            <div key={group} className="settings-group">
              <div className="shortcuts-group-heading">{group}</div>
              <div className="shortcuts-list">
                {items.map((item) => {
                  const isRecording = recordingId === item.id;
                  const isCustomized = Boolean(customShortcuts[item.id]);
                  const errorMsg =
                    rowError?.id === item.id ? rowError.message : null;
                  return (
                    <div
                      key={item.id}
                      className="shortcut-row-wrap"
                      data-shortcut-id={item.id}
                      data-recording={isRecording || undefined}
                      data-customized={isCustomized || undefined}
                    >
                      <div className="shortcut-row">
                        <div className="shortcut-info">
                          <div className="shortcut-title-row">
                            <span className="shortcut-title">{item.title}</span>
                            {!item.customizable ? (
                              <span className="shortcut-badge shortcut-badge--builtin">
                                内置
                              </span>
                            ) : isCustomized ? (
                              <span className="shortcut-badge shortcut-badge--custom">
                                已自定义
                              </span>
                            ) : null}
                          </div>
                          <span className="shortcut-desc">
                            {item.description}
                          </span>
                        </div>
                        <div className="shortcut-controls">
                          <div className="shortcut-keys">
                            {item.shortcut ? (
                              item.shortcut
                                .split(" / ")
                                .map((combo) => <Kbd key={combo}>{combo}</Kbd>)
                            ) : (
                              <span className="shortcut-unbound">未绑定</span>
                            )}
                          </div>
                          {item.customizable && (
                            <div className="shortcut-actions">
                              {isRecording ? (
                                <Button
                                  variant="primary"
                                  className="shortcut-record-btn shortcut-record-btn--active"
                                  onClick={() => {
                                    setRecordingId(null);
                                    setRowError(null);
                                  }}
                                >
                                  按下新快捷键，Esc 取消
                                </Button>
                              ) : (
                                <Button
                                  className="shortcut-record-btn"
                                  aria-label={`录制 ${item.title} 快捷键`}
                                  onClick={() => {
                                    setRowError(null);
                                    setRecordingId(item.id);
                                  }}
                                >
                                  录制
                                </Button>
                              )}
                              {isCustomized && (
                                <Button
                                  variant="ghost"
                                  className="shortcut-reset-btn"
                                  aria-label={`恢复 ${item.title} 默认快捷键`}
                                  onClick={() => handleResetOne(item.id)}
                                >
                                  恢复默认
                                </Button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                      {errorMsg && (
                        <div className="shortcut-error" role="alert">
                          {errorMsg}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
