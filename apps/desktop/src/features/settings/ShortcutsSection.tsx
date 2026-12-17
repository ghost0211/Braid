import { RotateCcw, Search } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { reportError } from "../../app/actions";
import { getCommands, subscribeCommands } from "../../app/commands";
import { normalizeKeyEventToShortcut } from "../../app/shortcuts";
import { Button, Input, Kbd } from "../../components/ui";
import { useI18n } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import {
  buildShortcutList,
  filterShortcuts,
  findShortcutConflict,
  shortcutGroupLabel,
  shortcutGroupOrder,
} from "./shortcuts-data";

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
  const { locale, t } = useI18n();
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
    () => buildShortcutList(commands, customShortcuts, locale),
    [commands, customShortcuts, locale],
  );
  const filtered = useMemo(
    () => filterShortcuts(allShortcuts, query),
    [allShortcuts, query],
  );

  const grouped = useMemo(
    () =>
      shortcutGroupOrder
        .map((group) => ({
          group,
          label: shortcutGroupLabel(group, locale),
          items: filtered.filter((entry) => entry.group === group),
        }))
        .filter((section) => section.items.length > 0),
    [filtered, locale],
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
          message: t("settings.shortcuts.invalidCombo"),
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
          message: t("settings.shortcuts.conflict", {
            combo,
            title: conflict.title,
          }),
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
  }, [recordingId, allShortcuts, customShortcuts, save, t]);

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
          <h2 id="settings-shortcuts-h">{t("settings.shortcuts.title")}</h2>
          <p>{t("settings.shortcuts.subtitle")}</p>
        </div>
        <Button
          disabled={customCount === 0}
          onClick={handleResetAll}
          aria-label={t("settings.shortcuts.resetAll")}
        >
          <RotateCcw size={13} aria-hidden="true" />
          {t("settings.shortcuts.resetAll")}
        </Button>
      </header>

      <div className="settings-search-box">
        <Search size={14} aria-hidden="true" />
        <Input
          aria-label={t("settings.shortcuts.searchAria")}
          placeholder={t("settings.shortcuts.searchPlaceholder")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {grouped.length === 0 ? (
        <p className="settings-empty-note">{t("settings.shortcuts.empty")}</p>
      ) : (
        <div className="shortcuts-groups">
          {grouped.map(({ group, label, items }) => (
            <div
              key={group}
              data-setting={
                group === "navigation"
                  ? "navShortcuts"
                  : group === "session"
                    ? "sessionShortcuts"
                    : undefined
              }
              className="settings-group"
            >
              <div className="shortcuts-group-heading">{label}</div>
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
                                {t("settings.shortcuts.builtin")}
                              </span>
                            ) : isCustomized ? (
                              <span className="shortcut-badge shortcut-badge--custom">
                                {t("settings.shortcuts.customized")}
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
                              <span className="shortcut-unbound">
                                {t("settings.shortcuts.unbound")}
                              </span>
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
                                  {t("settings.shortcuts.recordingPrompt")}
                                </Button>
                              ) : (
                                <Button
                                  className="shortcut-record-btn"
                                  aria-label={t(
                                    "settings.shortcuts.recordAria",
                                    { title: item.title },
                                  )}
                                  onClick={() => {
                                    setRowError(null);
                                    setRecordingId(item.id);
                                  }}
                                >
                                  {t("settings.shortcuts.record")}
                                </Button>
                              )}
                              {isCustomized && (
                                <Button
                                  variant="ghost"
                                  className="shortcut-reset-btn"
                                  aria-label={t(
                                    "settings.shortcuts.resetAria",
                                    { title: item.title },
                                  )}
                                  onClick={() => handleResetOne(item.id)}
                                >
                                  {t("common.restoreDefault")}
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
