import { Search } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { getCommands, subscribeCommands } from "../../app/commands";
import { Input, Kbd } from "../../components/ui";
import {
  buildShortcutList,
  filterShortcuts,
  type ShortcutEntry,
} from "./shortcuts-data";

const groupOrder: readonly ShortcutEntry["group"][] = [
  "导航与视图",
  "任务切换",
  "会话与审批",
  "审阅",
];

/** Read-only searchable shortcut reference for M1 (custom recording planned in M2). */
export function ShortcutsSection() {
  const commands = useSyncExternalStore(subscribeCommands, getCommands);
  const [query, setQuery] = useState("");

  const allShortcuts = useMemo(() => buildShortcutList(commands), [commands]);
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

  return (
    <section
      className="settings-section"
      aria-labelledby="settings-shortcuts-h"
    >
      <header className="settings-section-header">
        <h2 id="settings-shortcuts-h">快捷键</h2>
        <p>查看所有全局与上下文快捷键。快捷键自定义录制计划于 M2 支持。</p>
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
                {items.map((item) => (
                  <div key={item.id} className="shortcut-row">
                    <div className="shortcut-info">
                      <span className="shortcut-title">{item.title}</span>
                      <span className="shortcut-desc">{item.description}</span>
                    </div>
                    <div className="shortcut-keys">
                      {item.shortcut.split(" / ").map((combo) => (
                        <Kbd key={combo}>{combo}</Kbd>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
