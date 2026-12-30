import type { ProviderId, SlashCommand } from "@braid/protocol-ts";
import { t } from "../../i18n";
import { parseRemoteProviderId } from "../settings/provider-meta";

export interface ParsedAuthSlashCommand {
  action: "login" | "logout";
  target: string | null;
}

const AUTH_CMD_RE =
  /^\/(login|logout)(?:\s+([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?$/i;

/**
 * Parses `/login [target]` and `/logout [target]` slash commands entered in a composer.
 * Multi-line prompts or free-form sentences starting with `/login ...` are ignored.
 */
export function parseAuthSlashCommand(
  text: string,
): ParsedAuthSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) {
    return null;
  }
  const match = AUTH_CMD_RE.exec(trimmed);
  if (!match) return null;
  return {
    action: match[1].toLowerCase() === "logout" ? "logout" : "login",
    target: match[2]?.trim() || null,
  };
}

/** Returns whether `providerId` supports Braid's built-in `/login` and `/logout` commands. */
export function supportsBuiltinAuthCommand(
  providerId: ProviderId | undefined,
): {
  login: boolean;
  logout: boolean;
  requiresTarget: boolean;
} {
  if (!providerId) {
    return { login: false, logout: false, requiresTarget: false };
  }
  const remote = parseRemoteProviderId(providerId);
  if (remote) {
    if (remote.isCustomAcp) {
      return { login: false, logout: false, requiresTarget: false };
    }
    return {
      login: true,
      logout: true,
      requiresTarget: remote.kind === "pi",
    };
  }
  switch (providerId) {
    case "agy":
    case "codex":
    case "claude":
    case "opencode":
    case "mock":
      return { login: true, logout: true, requiresTarget: false };
    case "pi":
      return { login: true, logout: true, requiresTarget: true };
    case "kimi":
    case "minimax":
      return { login: true, logout: false, requiresTarget: false };
    default:
      return { login: false, logout: false, requiresTarget: false };
  }
}

/**
 * Appends built-in `/login` and `/logout` entries to the composer slash-command list
 * when supported by `providerId` and not already provided by the adapter.
 */
export function mergeAuthSlashCommands(
  providerId: ProviderId | undefined,
  commands: readonly SlashCommand[],
): SlashCommand[] {
  const support = supportsBuiltinAuthCommand(providerId);
  if (!support.login && !support.logout) {
    return [...commands];
  }
  const seen = new Set(
    commands.map((cmd) => cmd.name.trim().replace(/^\/+/, "").toLowerCase()),
  );
  const next = [...commands];
  const inputHint = support.requiresTarget ? "[provider]" : null;
  if (support.login && !seen.has("login")) {
    next.push({
      name: "login",
      description: t("composer.slash.loginDesc"),
      inputHint,
    });
  }
  if (support.logout && !seen.has("logout")) {
    next.push({
      name: "logout",
      description: t("composer.slash.logoutDesc"),
      inputHint,
    });
  }
  return next;
}
