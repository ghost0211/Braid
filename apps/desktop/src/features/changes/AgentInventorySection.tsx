import type {
  McpServerStatus,
  ProviderInventory,
  SkillItem,
  Task,
} from "@braid/protocol-ts";
import {
  ChevronDown,
  ChevronRight,
  Plug,
  RefreshCw,
  Sparkles,
  Star,
  Terminal,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button, IconButton, toast } from "../../components/ui";
import { type MessageKey, useI18n } from "../../i18n";
import { api } from "../../lib/ipc";
import { useDraftsStore } from "../../stores/drafts";
import { isScratchWorkspace } from "../../stores/workspaces";
import {
  classifySlashCommand,
  normalizeCommandName,
  toggleFavoriteCommand,
  useFavoriteCommands,
} from "../composer/suggestions";
import "./agent-inventory.css";

interface AgentInventorySectionProps {
  task: Task;
  /** Initial collapse state (defaults to `false` for on-demand loading). */
  defaultExpanded?: boolean;
}

const KNOWN_SOURCE_KEYS: Readonly<Record<string, MessageKey>> = {
  user: "inventory.skills.source.user",
  repo: "inventory.skills.source.repo",
  project: "inventory.skills.source.project",
  system: "inventory.skills.source.system",
  admin: "inventory.skills.source.admin",
  skill: "inventory.skills.source.skill",
  extension: "inventory.skills.source.extension",
  template: "inventory.skills.source.template",
};

const MCP_STATUS_KEYS: Readonly<Record<McpServerStatus, MessageKey>> = {
  connected: "inventory.mcp.status.connected",
  failed: "inventory.mcp.status.failed",
  disconnected: "inventory.mcp.status.disconnected",
  unknown: "inventory.mcp.status.unknown",
};

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

/** Inserts `/command ` into the active task's composer draft and focuses the input. */
export function insertCommandIntoTaskDraft(
  taskId: string,
  commandName: string,
): string {
  const bare = commandName.trim().replace(/^\/+/, "");
  if (!bare) return "";
  const token = `/${bare}`;
  let caretPos = token.length + 1;

  useDraftsStore.getState().update(taskId, (current) => {
    const trimmedStart = current.text.trimStart();
    if (!trimmedStart) {
      const nextText = `${token} `;
      caretPos = nextText.length;
      return { ...current, text: nextText };
    }
    if (
      trimmedStart === token ||
      trimmedStart.startsWith(`${token} `) ||
      trimmedStart.startsWith(`${token}\n`)
    ) {
      const nextText = trimmedStart === token ? `${token} ` : trimmedStart;
      caretPos = nextText.length;
      return { ...current, text: nextText };
    }
    const nextText = `${token} ${trimmedStart}`;
    caretPos = token.length + 1;
    return { ...current, text: nextText };
  });

  const input = document.querySelector<HTMLTextAreaElement>(
    "[data-braid-composer-input]",
  );
  if (input) {
    input.focus();
    window.requestAnimationFrame(() => {
      if (document.activeElement === input) {
        input.setSelectionRange(caretPos, caretPos);
      }
    });
  }

  return bare;
}

/** Collapsible on-demand Agent Capabilities section mounted at the bottom of `InfoPanel`. */
export function AgentInventorySection({
  task,
  defaultExpanded = false,
}: AgentInventorySectionProps) {
  const { locale, t: tr } = useI18n();
  const favorites = useFavoriteCommands();
  const contentId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [inventory, setInventory] = useState<ProviderInventory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const loadedScopeRef = useRef<string | null>(null);

  const effectiveWorkspaceId = isScratchWorkspace(task.workspaceId)
    ? null
    : task.workspaceId;
  const scopeKey = `${task.provider}::${effectiveWorkspaceId ?? ""}`;

  const fetchInventory = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await api.providerInventory(
        task.provider,
        effectiveWorkspaceId,
      );
      if (requestSeqRef.current !== seq) return;
      loadedScopeRef.current = scopeKey;
      setInventory(result);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError(errorMessage(err));
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [task.provider, effectiveWorkspaceId, scopeKey]);

  // Reset inventory when switching to a task on another provider/workspace; load only when expanded.
  useEffect(() => {
    if (loadedScopeRef.current !== scopeKey) {
      requestSeqRef.current += 1;
      loadedScopeRef.current = null;
      setInventory(null);
      setError(null);
      setLoading(false);
    }
    if (expanded && loadedScopeRef.current !== scopeKey) {
      void fetchInventory();
    }
  }, [expanded, scopeKey, fetchInventory]);

  const sortedSkills = useMemo(() => {
    if (!inventory) return [] as SkillItem[];
    return [...inventory.skills].sort((a, b) => {
      const aFav = favorites.has(normalizeCommandName(a.name)) ? 0 : 1;
      const bFav = favorites.has(normalizeCommandName(b.name)) ? 0 : 1;
      if (aFav !== bFav) return aFav - bFav;
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return 0;
    });
  }, [inventory, favorites]);

  const handleToggle = () => {
    setExpanded((prev) => !prev);
  };

  const handleRefresh = () => {
    if (!expanded) {
      setExpanded(true);
    }
    void fetchInventory();
  };

  const handleInsert = (name: string) => {
    const bare = insertCommandIntoTaskDraft(task.id, name);
    if (bare) {
      toast(tr("inventory.skills.insertedToast", { name: bare }));
    }
  };

  const formatSource = (source: string): string => {
    const key = KNOWN_SOURCE_KEYS[source.trim().toLowerCase()];
    return key ? tr(key) : source;
  };

  const summaryText = inventory
    ? inventory.supportsMcpInspection
      ? tr("inventory.summary", {
          skills: inventory.skills.length,
          mcp: inventory.mcpServers.length,
          commands: inventory.commands.length,
        })
      : tr("inventory.summaryNoMcp", {
          skills: inventory.skills.length,
          commands: inventory.commands.length,
        })
    : null;

  const updatedTimeText =
    inventory && inventory.fetchedAt > 0
      ? new Date(inventory.fetchedAt).toLocaleTimeString(locale, {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
      : null;

  return (
    <section className="agent-inv" aria-label={tr("inventory.sectionAria")}>
      <div className="agent-inv-header">
        <button
          type="button"
          className="agent-inv-toggle"
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={tr("inventory.toggleAria")}
          onClick={handleToggle}
        >
          {expanded ? (
            <ChevronDown size={13} aria-hidden="true" />
          ) : (
            <ChevronRight size={13} aria-hidden="true" />
          )}
          <span className="agent-inv-title">
            {tr("inventory.sectionTitle")}
          </span>
          {summaryText && (
            <span className="agent-inv-summary">{summaryText}</span>
          )}
        </button>
        <IconButton
          label={tr("inventory.refreshAria")}
          disabled={loading}
          onClick={handleRefresh}
        >
          <RefreshCw
            size={12}
            className={loading ? "agent-inv-spin" : undefined}
            aria-hidden="true"
          />
        </IconButton>
      </div>

      {expanded && (
        <div id={contentId} className="agent-inv-body">
          {loading && !inventory && (
            <div className="agent-inv-state" role="status">
              <RefreshCw
                size={12}
                className="agent-inv-spin"
                aria-hidden="true"
              />
              <span>{tr("inventory.loading")}</span>
            </div>
          )}

          {error && (
            <div
              className="agent-inv-state agent-inv-state--error"
              role="alert"
            >
              <span>{tr("inventory.loadFailed", { error })}</span>
              <Button variant="ghost" onClick={() => void fetchInventory()}>
                {tr("inventory.retry")}
              </Button>
            </div>
          )}

          {inventory && (
            <>
              {/* Skills */}
              <div className="agent-inv-group">
                <div className="agent-inv-group-head">
                  <span className="agent-inv-group-title">
                    <Sparkles size={12} aria-hidden="true" />
                    {tr("inventory.skills.title")}
                  </span>
                  <span className="agent-inv-count">{sortedSkills.length}</span>
                </div>
                {sortedSkills.length === 0 ? (
                  <p className="agent-inv-empty">
                    {tr("inventory.skills.empty")}
                  </p>
                ) : (
                  <ul className="agent-inv-list">
                    {sortedSkills.map((skill) => {
                      const bare = skill.name.trim().replace(/^\/+/, "");
                      const fav = favorites.has(normalizeCommandName(bare));
                      return (
                        <li
                          key={skill.name}
                          className="agent-inv-item"
                          data-disabled={!skill.enabled || undefined}
                        >
                          <button
                            type="button"
                            className="agent-inv-insert-btn"
                            disabled={!skill.enabled}
                            aria-label={tr("inventory.skills.insertAria", {
                              name: bare,
                            })}
                            onClick={() => handleInsert(bare)}
                          >
                            <span className="agent-inv-item-head">
                              <span className="agent-inv-name">/{bare}</span>
                              {skill.inputHint && (
                                <code className="agent-inv-hint">
                                  {skill.inputHint}
                                </code>
                              )}
                              {skill.source && (
                                <span
                                  className="agent-inv-tag"
                                  data-tone="skill"
                                >
                                  {formatSource(skill.source)}
                                </span>
                              )}
                              {!skill.enabled && (
                                <span
                                  className="agent-inv-tag"
                                  data-tone="disabled"
                                >
                                  {tr("inventory.skills.disabled")}
                                </span>
                              )}
                            </span>
                            {skill.description && (
                              <span className="agent-inv-desc">
                                {skill.description}
                              </span>
                            )}
                          </button>
                          <IconButton
                            className="agent-inv-fav-btn"
                            label={tr(
                              fav
                                ? "inventory.skills.favoriteRemoveAria"
                                : "inventory.skills.favoriteAddAria",
                              { name: bare },
                            )}
                            aria-pressed={fav}
                            onClick={() => toggleFavoriteCommand(bare)}
                          >
                            <Star
                              size={12}
                              fill={fav ? "currentColor" : "none"}
                              aria-hidden="true"
                            />
                          </IconButton>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {/* MCP Servers */}
              <div className="agent-inv-group">
                <div className="agent-inv-group-head">
                  <span className="agent-inv-group-title">
                    <Plug size={12} aria-hidden="true" />
                    {tr("inventory.mcp.title")}
                  </span>
                  {inventory.supportsMcpInspection && (
                    <span className="agent-inv-count">
                      {inventory.mcpServers.length}
                    </span>
                  )}
                </div>
                {!inventory.supportsMcpInspection ? (
                  <p className="agent-inv-empty" role="status">
                    {tr("inventory.mcp.unsupported")}
                  </p>
                ) : inventory.mcpServers.length === 0 ? (
                  <p className="agent-inv-empty">{tr("inventory.mcp.empty")}</p>
                ) : (
                  <ul className="agent-inv-list">
                    {inventory.mcpServers.map((server) => (
                      <li key={server.name} className="agent-inv-mcp-item">
                        <div className="agent-inv-mcp-top">
                          <span
                            className="agent-inv-mcp-dot"
                            data-status={server.status}
                            aria-hidden="true"
                          />
                          <code className="agent-inv-name">{server.name}</code>
                          <span
                            className="agent-inv-mcp-status"
                            data-status={server.status}
                          >
                            {tr(MCP_STATUS_KEYS[server.status])}
                          </span>
                          {server.toolCount !== null &&
                            server.toolCount !== undefined && (
                              <span className="agent-inv-mcp-tools">
                                {tr("inventory.mcp.toolsCount", {
                                  count: server.toolCount,
                                })}
                              </span>
                            )}
                        </div>
                        {server.error && (
                          <div className="agent-inv-mcp-error" role="status">
                            {server.error}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Slash Commands */}
              <div className="agent-inv-group">
                <div className="agent-inv-group-head">
                  <span className="agent-inv-group-title">
                    <Terminal size={12} aria-hidden="true" />
                    {tr("inventory.commands.title")}
                  </span>
                  <span className="agent-inv-count">
                    {inventory.commands.length}
                  </span>
                </div>
                {inventory.commands.length === 0 ? (
                  <p className="agent-inv-empty">
                    {tr("inventory.commands.empty")}
                  </p>
                ) : (
                  <ul className="agent-inv-list">
                    {inventory.commands.map((command) => {
                      const bare = command.name.trim().replace(/^\/+/, "");
                      const { category, cleanDescription } =
                        classifySlashCommand(command);
                      const fav = favorites.has(normalizeCommandName(bare));
                      return (
                        <li key={command.name} className="agent-inv-item">
                          <button
                            type="button"
                            className="agent-inv-insert-btn"
                            aria-label={tr("inventory.commands.insertAria", {
                              name: bare,
                            })}
                            onClick={() => handleInsert(bare)}
                          >
                            <span className="agent-inv-item-head">
                              <span className="agent-inv-name">/{bare}</span>
                              {command.inputHint && (
                                <code className="agent-inv-hint">
                                  {command.inputHint}
                                </code>
                              )}
                              <span
                                className="agent-inv-tag"
                                data-tone={
                                  category === "skill" ? "skill" : undefined
                                }
                              >
                                {tr(`inventory.category.${category}`)}
                              </span>
                            </span>
                            {cleanDescription && (
                              <span className="agent-inv-desc">
                                {cleanDescription}
                              </span>
                            )}
                          </button>
                          <IconButton
                            className="agent-inv-fav-btn"
                            label={tr(
                              fav
                                ? "inventory.skills.favoriteRemoveAria"
                                : "inventory.skills.favoriteAddAria",
                              { name: bare },
                            )}
                            aria-pressed={fav}
                            onClick={() => toggleFavoriteCommand(bare)}
                          >
                            <Star
                              size={12}
                              fill={fav ? "currentColor" : "none"}
                              aria-hidden="true"
                            />
                          </IconButton>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {updatedTimeText && (
                <div className="agent-inv-footer">
                  {tr("inventory.updatedAt", { time: updatedTimeText })}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
