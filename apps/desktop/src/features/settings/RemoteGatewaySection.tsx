import type {
  GatewayBindMode,
  GatewayDevicePlatform,
  LocalMcpStatus,
  RemoteGatewayConfig,
  RemoteGatewayDevice,
  RemoteGatewayPairingTicket,
  RemoteGatewayStatus,
} from "@braid/protocol-ts";
import {
  AlertTriangle,
  Copy,
  Laptop,
  QrCode,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Tablet,
  Trash2,
  Wifi,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, Dialog, Input, Switch, toast } from "../../components/ui";
import {
  formatRelativeTime,
  type Locale,
  type MessageKey,
  useI18n,
} from "../../i18n";
import { api } from "../../lib/ipc";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { copyTextToClipboard } from "./provider-meta";

const DEFAULT_GATEWAY_CONFIG: RemoteGatewayConfig = {
  enabled: false,
  bindMode: "tailscale",
  customBindIp: null,
  port: 7433,
  hostName: null,
  allowLan: false,
};

const bindModeOptions: readonly {
  value: GatewayBindMode;
  labelKey: MessageKey;
  descKey: MessageKey;
}[] = [
  {
    value: "tailscale",
    labelKey: "settings.remote.bindMode.tailscale",
    descKey: "settings.remote.bindMode.tailscaleDesc",
  },
  {
    value: "loopback",
    labelKey: "settings.remote.bindMode.loopback",
    descKey: "settings.remote.bindMode.loopbackDesc",
  },
  {
    value: "custom",
    labelKey: "settings.remote.bindMode.custom",
    descKey: "settings.remote.bindMode.customDesc",
  },
];

function extractErrorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function isValidIpLiteral(raw: string): boolean {
  const trimmed = raw.trim();
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (ipv4) {
    return ipv4
      .slice(1)
      .every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  if (trimmed === "::" || trimmed === "::1") return true;
  return /^[0-9a-fA-F:]+$/.test(trimmed) && trimmed.includes(":");
}

function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatDeviceTimestamp(ts: number, locale: Locale): string {
  if (!Number.isFinite(ts) || ts <= 0) return "-";
  const date = new Date(ts);
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "zh-CN", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function platformLabelKey(platform: GatewayDevicePlatform): MessageKey {
  switch (platform) {
    case "android":
      return "settings.remote.devicePlatform.android";
    case "ios":
      return "settings.remote.devicePlatform.ios";
    case "desktop":
      return "settings.remote.devicePlatform.desktop";
    default:
      return "settings.remote.devicePlatform.other";
  }
}

function PlatformIcon({ platform }: { platform: GatewayDevicePlatform }) {
  switch (platform) {
    case "android":
      return <Smartphone size={15} aria-hidden="true" />;
    case "ios":
      return <Tablet size={15} aria-hidden="true" />;
    case "desktop":
      return <Laptop size={15} aria-hidden="true" />;
    default:
      return <Wifi size={15} aria-hidden="true" />;
  }
}

function qrSvgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function mcpSnippets(path: string) {
  // Quote paths for PowerShell on Windows and POSIX shells elsewhere.
  const windows = /^[a-z]:\\|^\\\\/i.test(path);
  const command =
    path === "braid"
      ? path
      : `'${path.replaceAll("'", windows ? "''" : "'\\''")}'`;
  return {
    claude: `claude mcp add braid -- ${command} mcp`,
    codex: `codex mcp add braid -- ${command} mcp`,
    json: JSON.stringify(
      { mcpServers: { braid: { command: path, args: ["mcp"] } } },
      null,
      2,
    ),
  };
}

function LocalMcpCard({
  status,
  onChange,
  disabled,
}: {
  status: LocalMcpStatus | null;
  onChange: (status: LocalMcpStatus) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const snippets = mcpSnippets(status?.cliPath ?? "braid");

  const update = async (enabled?: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      if (enabled === undefined) {
        onChange(await api.gatewayLocalMcpRotateToken());
        toast(t("settings.remote.mcpRotated"));
      } else {
        onChange(await api.gatewayLocalMcpSetEnabled(enabled));
      }
    } catch (error) {
      reportError(error);
      // A failed write may still have revoked the in-memory credential.
      await api.gatewayLocalMcpStatus().then(onChange, reportError);
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text: string) => {
    if (await copyTextToClipboard(text)) toast(t("settings.remote.mcpCopied"));
    else toast(t("common.copyFailed"), "error");
  };

  return (
    <div className="provider-card remote-status-card">
      <div className="provider-card-header">
        <div className="provider-card-identity">
          <span
            className="remote-status-pill"
            data-running={Boolean(status?.running)}
            aria-live="polite"
          >
            <span className="remote-status-dot" aria-hidden="true" />
            {busy
              ? t("settings.remote.statusStarting")
              : status?.running
                ? t("settings.remote.mcpListening")
                : t("settings.remote.mcpStopped")}
          </span>
          <label className="provider-card-name" htmlFor="setting-local-mcp">
            {t("settings.remote.mcpTitle")}
          </label>
        </div>
        <Switch
          id="setting-local-mcp"
          aria-label={t("settings.remote.mcpTitle")}
          checked={status?.enabled ?? false}
          disabled={disabled || busy || !status}
          onCheckedChange={(checked) => void update(checked)}
        />
      </div>
      <p className="settings-row-desc remote-status-desc">
        {t("settings.remote.mcpDesc")}
      </p>
      {status?.enabled && (
        <>
          <div className="settings-inline-actions">
            {status.baseUrl && <code>{status.baseUrl}</code>}
            <Button
              variant="ghost"
              disabled={disabled || busy || !status.running}
              onClick={() => void update()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              {t("settings.remote.mcpRotate")}
            </Button>
          </div>
          <div className="remote-mcp-config">
            <span className="settings-row-label">
              {t("settings.remote.mcpConnect")}
            </span>
            <code>{status.cliPath} mcp</code>
            <span className="settings-row-desc">
              {t("settings.remote.mcpHint")}
            </span>
            <div className="settings-inline-actions">
              {(["claude", "codex", "json"] as const).map((target) => (
                <Button
                  key={target}
                  disabled={busy || !status.running}
                  onClick={() => void copy(snippets[target])}
                >
                  <Copy size={13} aria-hidden="true" />
                  {t(`settings.remote.mcpCopy.${target}`)}
                </Button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** Remote gateway configuration, live status, QR pairing modal, and paired device management. */
export function RemoteGatewaySection() {
  const { locale, t } = useI18n();
  const settings = useSettingsStore((state) => state.settings);
  const saveSettings = useSettingsStore((state) => state.save);
  const openSettings = useUiStore((state) => state.openSettings);

  const [localMcp, setLocalMcp] = useState<LocalMcpStatus | null>(null);
  const [status, setStatus] = useState<RemoteGatewayStatus | null>(null);
  const [config, setConfig] = useState<RemoteGatewayConfig>(
    DEFAULT_GATEWAY_CONFIG,
  );
  const [devices, setDevices] = useState<RemoteGatewayDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [toggling, setToggling] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Editable form draft (kept separate from persisted config so errors never wipe user input).
  const [bindModeDraft, setBindModeDraft] =
    useState<GatewayBindMode>("tailscale");
  const [customIpDraft, setCustomIpDraft] = useState("");
  const [portDraft, setPortDraft] = useState("7433");
  const [hostNameDraft, setHostNameDraft] = useState("");
  const [allowLanDraft, setAllowLanDraft] = useState(false);

  // Pairing dialog state
  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [ticket, setTicket] = useState<RemoteGatewayPairingTicket | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Revoke & history cleanup state
  const [revokeTarget, setRevokeTarget] = useState<RemoteGatewayDevice | null>(
    null,
  );
  const [revokeAllOpen, setRevokeAllOpen] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const syncDraftFromConfig = useCallback((cfg: RemoteGatewayConfig) => {
    setBindModeDraft(cfg.bindMode);
    setCustomIpDraft(cfg.customBindIp ?? "");
    setPortDraft(String(cfg.port));
    setHostNameDraft(cfg.hostName ?? "");
    setAllowLanDraft(cfg.allowLan);
    setFormError(null);
  }, []);

  const loadAll = useCallback(
    async (options?: { syncDraft?: boolean }) => {
      try {
        const [nextStatus, nextConfig, nextDevices, nextLocal] =
          await Promise.all([
            api.gatewayStatus(),
            api.gatewayConfigGet(),
            api.gatewayDeviceList(),
            api.gatewayLocalMcpStatus(),
          ]);
        setLocalMcp(nextLocal);
        setStatus(nextStatus);
        setConfig(nextConfig);
        setDevices(nextDevices);
        setLoadError(null);
        if (options?.syncDraft) {
          syncDraftFromConfig(nextConfig);
        }
      } catch (error) {
        setLoadError(
          t("settings.remote.loadFailed", {
            error: extractErrorMessage(error),
          }),
        );
      } finally {
        setLoading(false);
      }
    },
    [syncDraftFromConfig, t],
  );

  useEffect(() => {
    void loadAll({ syncDraft: true });
  }, [loadAll]);

  // Countdown tick while pairing modal is open with an active ticket.
  useEffect(() => {
    if (!pairDialogOpen || !ticket) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pairDialogOpen, ticket]);

  const draftDirty = useMemo(() => {
    const normalizedIp = customIpDraft.trim() || null;
    const normalizedHost = hostNameDraft.trim() || null;
    return (
      bindModeDraft !== config.bindMode ||
      normalizedIp !== (config.customBindIp ?? null) ||
      portDraft.trim() !== String(config.port) ||
      normalizedHost !== (config.hostName ?? null) ||
      allowLanDraft !== config.allowLan
    );
  }, [
    allowLanDraft,
    bindModeDraft,
    config.allowLan,
    config.bindMode,
    config.customBindIp,
    config.hostName,
    config.port,
    customIpDraft,
    hostNameDraft,
    portDraft,
  ]);

  const sortedDevices = useMemo(() => {
    const rank = (device: RemoteGatewayDevice) => {
      if (device.revokedAt !== null) return 2;
      return device.online ? 0 : 1;
    };
    return [...devices].sort((a, b) => {
      const rankDiff = rank(a) - rank(b);
      if (rankDiff !== 0) return rankDiff;
      return b.lastSeenAt - a.lastSeenAt || b.createdAt - a.createdAt;
    });
  }, [devices]);

  const activeDevices = useMemo(
    () => devices.filter((device) => device.revokedAt === null),
    [devices],
  );

  const revokedDevices = useMemo(
    () => devices.filter((device) => device.revokedAt !== null),
    [devices],
  );

  const handleToggleEnabled = async (checked: boolean) => {
    if (toggling) return;
    setToggling(true);
    setFormError(null);
    try {
      const nextConfig: RemoteGatewayConfig = {
        ...config,
        enabled: checked,
      };
      const nextStatus = await api.gatewayConfigSet(nextConfig);
      setConfig(nextConfig);
      setStatus(nextStatus);
      const [nextDevices, nextLocal] = await Promise.all([
        api.gatewayDeviceList(),
        api.gatewayLocalMcpStatus(),
      ]);
      setLocalMcp(nextLocal);
      setDevices(nextDevices);
      toast(
        checked
          ? t("settings.remote.enabledToast")
          : t("settings.remote.disabledToast"),
      );
    } catch (error) {
      const msg = extractErrorMessage(error);
      setFormError(msg);
      reportError(error);
    } finally {
      setToggling(false);
    }
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await loadAll({ syncDraft: !draftDirty });
    } finally {
      setRefreshing(false);
    }
  };

  const handleSaveConfig = async () => {
    if (savingConfig) return;
    setFormError(null);

    const trimmedPort = portDraft.trim();
    const parsedPort = Number(trimmedPort);
    if (
      !/^\d+$/.test(trimmedPort) ||
      !Number.isInteger(parsedPort) ||
      parsedPort < 1024 ||
      parsedPort > 65535
    ) {
      setFormError(t("settings.remote.portValidationError"));
      return;
    }

    const trimmedIp = customIpDraft.trim();
    if (bindModeDraft === "custom") {
      if (!trimmedIp) {
        setFormError(t("settings.remote.customIpRequired"));
        return;
      }
      if (!isValidIpLiteral(trimmedIp)) {
        setFormError(t("settings.remote.customIpInvalid"));
        return;
      }
    }

    const nextConfig: RemoteGatewayConfig = {
      enabled: config.enabled,
      bindMode: bindModeDraft,
      customBindIp: bindModeDraft === "custom" ? trimmedIp : null,
      port: parsedPort,
      hostName: hostNameDraft.trim() || null,
      allowLan: bindModeDraft === "custom" ? allowLanDraft : false,
    };

    setSavingConfig(true);
    try {
      const nextStatus = await api.gatewayConfigSet(nextConfig);
      setConfig(nextConfig);
      setStatus(nextStatus);
      syncDraftFromConfig(nextConfig);
      const [nextDevices, nextLocal] = await Promise.all([
        api.gatewayDeviceList(),
        api.gatewayLocalMcpStatus(),
      ]);
      setLocalMcp(nextLocal);
      setDevices(nextDevices);
      toast(t("settings.remote.savedToast"));
    } catch (error) {
      const msg = extractErrorMessage(error);
      setFormError(msg);
      reportError(error);
    } finally {
      setSavingConfig(false);
    }
  };

  const issuePairingTicket = useCallback(async () => {
    setPairingLoading(true);
    setPairingError(null);
    try {
      const issued = await api.gatewayCreatePairing(300, null);
      setTicket(issued);
      setNowMs(Date.now());
    } catch (error) {
      setPairingError(extractErrorMessage(error));
    } finally {
      setPairingLoading(false);
    }
  }, []);

  const handleOpenPairingDialog = () => {
    setTicket(null);
    setPairingError(null);
    setPairDialogOpen(true);
    void issuePairingTicket();
  };

  const handleCopyUrl = async () => {
    if (!status?.baseUrl) return;
    const ok = await copyTextToClipboard(status.baseUrl);
    if (ok) toast(t("settings.remote.copiedUrl", { url: status.baseUrl }));
    else toast(t("common.copyFailed"), "error");
  };

  const handleCopyCode = async () => {
    if (!ticket) return;
    const ok = await copyTextToClipboard(ticket.code);
    if (ok) toast(t("settings.remote.copiedCode"));
    else toast(t("common.copyFailed"), "error");
  };

  const handleCopyUri = async () => {
    if (!ticket) return;
    const ok = await copyTextToClipboard(ticket.uri);
    if (ok) toast(t("settings.remote.copiedUri"));
    else toast(t("common.copyFailed"), "error");
  };

  const handleEnableTrayNow = async () => {
    try {
      await saveSettings({ closeToTray: true });
      toast(t("settings.remote.enableTrayDone"));
    } catch (error) {
      reportError(error);
    }
  };

  const handleConfirmRevokeDevice = async () => {
    if (!revokeTarget || revoking) return;
    setRevoking(true);
    try {
      await api.gatewayDeviceRevoke(revokeTarget.id);
      const targetName = revokeTarget.name;
      setRevokeTarget(null);
      await loadAll({ syncDraft: false });
      toast(t("settings.remote.revokeDeviceDone", { name: targetName }));
    } catch (error) {
      reportError(error);
    } finally {
      setRevoking(false);
    }
  };

  const handleConfirmRevokeAll = async () => {
    if (revoking) return;
    setRevoking(true);
    try {
      const count = await api.gatewayDeviceRevoke(null);
      setRevokeAllOpen(false);
      await loadAll({ syncDraft: false });
      toast(t("settings.remote.revokeAllDone", { count }));
    } catch (error) {
      reportError(error);
    } finally {
      setRevoking(false);
    }
  };

  const handleDeleteDevice = async (device: RemoteGatewayDevice) => {
    if (deleting) return;
    setDeleting(true);
    try {
      await api.gatewayDeviceDelete(device.id);
      await loadAll({ syncDraft: false });
      toast(t("settings.remote.deleteDeviceDone", { name: device.name }));
    } catch (error) {
      reportError(error);
    } finally {
      setDeleting(false);
    }
  };

  const handleClearRevoked = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      const count = await api.gatewayDeviceDelete(null);
      await loadAll({ syncDraft: false });
      toast(t("settings.remote.clearRevokedDone", { count }));
    } catch (error) {
      reportError(error);
    } finally {
      setDeleting(false);
    }
  };

  const isRunning = Boolean(status?.running);
  const remainingSecs = ticket
    ? Math.max(0, Math.ceil((ticket.expiresAt - nowMs) / 1000))
    : 0;
  const ticketExpired = Boolean(ticket && remainingSecs <= 0);
  const qrDataUrl = useMemo(
    () => (ticket ? qrSvgToDataUrl(ticket.qrSvg) : null),
    [ticket],
  );
  const showTrayHint = Boolean(
    (config.enabled || isRunning) && !settings.closeToTray,
  );

  return (
    <section className="settings-section" aria-labelledby="settings-remote-h">
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="settings-remote-h">{t("settings.remote.title")}</h2>
          <p>{t("settings.remote.subtitle")}</p>
        </div>
        <div className="settings-inline-actions">
          <Button
            variant="ghost"
            disabled={refreshing || loading}
            aria-label={t("settings.remote.refreshStatusAria")}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw
              size={13}
              className={refreshing ? "settings-spin" : undefined}
              aria-hidden="true"
            />
            {t("settings.remote.refreshStatus")}
          </Button>
          <Button
            variant="primary"
            disabled={!isRunning || toggling}
            title={
              !isRunning ? t("settings.remote.pairNeedRunning") : undefined
            }
            data-setting="remotePairing"
            onClick={handleOpenPairingDialog}
          >
            <QrCode size={14} aria-hidden="true" />
            {t("settings.remote.pairButton")}
          </Button>
        </div>
      </header>

      {loadError && (
        <div className="settings-danger-banner" role="alert">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{loadError}</span>
        </div>
      )}

      {/* Top status & enable card */}
      <div
        data-setting="remoteGateway"
        className="provider-card remote-status-card"
      >
        <div className="provider-card-header">
          <div className="provider-card-identity">
            <span
              className="remote-status-pill"
              data-running={isRunning ? "true" : "false"}
            >
              <span className="remote-status-dot" aria-hidden="true" />
              {toggling
                ? t("settings.remote.statusStarting")
                : isRunning
                  ? t("settings.remote.statusRunning")
                  : t("settings.remote.statusStopped")}
            </span>
            <label
              className="provider-card-name"
              htmlFor="setting-remote-enabled"
            >
              {t("settings.remote.enableLabel")}
            </label>
          </div>
          <div className="provider-card-actions">
            <Switch
              id="setting-remote-enabled"
              aria-label={t("settings.remote.enableLabel")}
              checked={config.enabled}
              disabled={loading || toggling}
              onCheckedChange={(checked) => void handleToggleEnabled(checked)}
            />
          </div>
        </div>

        <p className="settings-row-desc remote-status-desc">
          {t("settings.remote.enableDesc")}
        </p>

        <dl className="remote-metrics-grid">
          <div className="remote-metric-item remote-metric-item--wide">
            <dt>{t("settings.remote.metricAddress")}</dt>
            <dd className="remote-metric-url">
              <code
                className="remote-mono-val"
                title={status?.baseUrl ?? undefined}
              >
                {status?.baseUrl ?? t("settings.remote.notListening")}
              </code>
              {status?.baseUrl && (
                <Button
                  variant="ghost"
                  aria-label={t("settings.remote.copyUrlAria")}
                  onClick={() => void handleCopyUrl()}
                >
                  <Copy size={13} aria-hidden="true" />
                  {t("settings.remote.copyUrl")}
                </Button>
              )}
            </dd>
          </div>
          <div className="remote-metric-item">
            <dt>{t("settings.remote.metricTailscaleIp")}</dt>
            <dd className="remote-mono-val">
              {status?.tailscaleIp ?? t("settings.remote.notDetected")}
            </dd>
          </div>
          <div className="remote-metric-item">
            <dt>{t("settings.remote.metricPairedDevices")}</dt>
            <dd>{status?.pairedDeviceCount ?? activeDevices.length}</dd>
          </div>
          <div className="remote-metric-item">
            <dt>{t("settings.remote.metricActiveWs")}</dt>
            <dd>{status?.activeWsConnections ?? 0}</dd>
          </div>
        </dl>

        {status?.fallbackToLoopback && (
          <div className="remote-warning-card" role="status">
            <AlertTriangle
              size={15}
              className="remote-warning-icon"
              aria-hidden="true"
            />
            <div className="remote-warning-body">
              <strong className="remote-warning-title">
                {t("settings.remote.fallbackTitle")}
              </strong>
              <p>{t("settings.remote.fallbackDesc")}</p>
              {status.fallbackReason && (
                <p className="remote-warning-reason">
                  {t("settings.remote.fallbackReason", {
                    reason: status.fallbackReason,
                  })}
                </p>
              )}
            </div>
          </div>
        )}

        {showTrayHint && (
          <div className="remote-info-banner" role="status">
            <div className="remote-info-body">
              <strong className="remote-info-title">
                {t("settings.remote.trayTipTitle")}
              </strong>
              <p>{t("settings.remote.trayTipDesc")}</p>
            </div>
            <div className="settings-inline-actions">
              <Button
                variant="primary"
                onClick={() => void handleEnableTrayNow()}
              >
                {t("settings.remote.enableTrayNow")}
              </Button>
              <Button variant="ghost" onClick={() => openSettings("general")}>
                {t("settings.remote.openGeneralSettings")}
              </Button>
            </div>
          </div>
        )}
      </div>

      <LocalMcpCard
        status={localMcp}
        onChange={setLocalMcp}
        disabled={loading || toggling || savingConfig || refreshing}
      />

      {/* Network & port settings */}
      <div className="settings-group">
        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.remote.networkHeading")}
            </span>
            <span className="settings-row-desc">
              {t("settings.remote.bindModeDesc")}
            </span>
          </div>

          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label={t("settings.remote.bindModeLabel")}
          >
            {bindModeOptions.map((option) => {
              const active = bindModeDraft === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                >
                  <input
                    type="radio"
                    name="remote-bind-mode"
                    className="sr-only"
                    checked={active}
                    onChange={() => {
                      setBindModeDraft(option.value);
                      if (formError) setFormError(null);
                    }}
                  />
                  <span className="settings-segment-title">
                    {t(option.labelKey)}
                  </span>
                  <span className="settings-segment-desc">
                    {t(option.descKey)}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        {bindModeDraft === "custom" && (
          <div className="settings-row settings-row--stacked">
            <div className="remote-form-grid">
              <div className="remote-field">
                <label
                  className="settings-row-label"
                  htmlFor="setting-remote-custom-ip"
                >
                  {t("settings.remote.customIpLabel")}
                </label>
                <Input
                  id="setting-remote-custom-ip"
                  aria-label={t("settings.remote.customIpLabel")}
                  placeholder={t("settings.remote.customIpPlaceholder")}
                  value={customIpDraft}
                  onChange={(event) => {
                    setCustomIpDraft(event.target.value);
                    if (formError) setFormError(null);
                  }}
                />
              </div>
            </div>

            <div className="remote-lan-optin">
              <label className="remote-checkbox-row">
                <input
                  type="checkbox"
                  checked={allowLanDraft}
                  onChange={(event) => {
                    setAllowLanDraft(event.target.checked);
                    if (formError) setFormError(null);
                  }}
                />
                <span>{t("settings.remote.allowLanLabel")}</span>
              </label>
              <p className="remote-lan-warning">
                <ShieldAlert size={13} aria-hidden="true" />
                <span>{t("settings.remote.allowLanWarn")}</span>
              </p>
            </div>
          </div>
        )}

        <div className="settings-row settings-row--stacked">
          <div className="remote-form-grid">
            <div className="remote-field">
              <label
                className="settings-row-label"
                htmlFor="setting-remote-port"
              >
                {t("settings.remote.portLabel")}
              </label>
              <Input
                id="setting-remote-port"
                type="number"
                min={1024}
                max={65535}
                aria-label={t("settings.remote.portLabel")}
                value={portDraft}
                onChange={(event) => {
                  setPortDraft(event.target.value);
                  if (formError) setFormError(null);
                }}
              />
              <span className="settings-row-desc">
                {t("settings.remote.portDesc")}
              </span>
            </div>

            <div className="remote-field">
              <label
                className="settings-row-label"
                htmlFor="setting-remote-hostname"
              >
                {t("settings.remote.hostNameLabel")}
              </label>
              <Input
                id="setting-remote-hostname"
                aria-label={t("settings.remote.hostNameLabel")}
                placeholder={t("settings.remote.hostNamePlaceholder", {
                  host: status?.hostName ?? "Braid-Host",
                })}
                value={hostNameDraft}
                onChange={(event) => {
                  setHostNameDraft(event.target.value);
                  if (formError) setFormError(null);
                }}
              />
              <span className="settings-row-desc">
                {t("settings.remote.hostNameDesc")}
              </span>
            </div>
          </div>

          {formError && (
            <p className="settings-field-error" role="alert">
              {formError}
            </p>
          )}

          {draftDirty && (
            <div className="remote-form-actions">
              <Button
                variant="primary"
                disabled={savingConfig}
                onClick={() => void handleSaveConfig()}
              >
                {savingConfig
                  ? t("settings.remote.saving")
                  : t("settings.remote.saveAndApply")}
              </Button>
              <Button
                variant="ghost"
                disabled={savingConfig}
                onClick={() => syncDraftFromConfig(config)}
              >
                {t("settings.remote.resetDraft")}
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* Paired devices list */}
      <div data-setting="remoteDevices" className="settings-group">
        <div className="settings-row">
          <div className="settings-row-info">
            <h3 className="remote-subheading">
              {t("settings.remote.devicesHeading")}
            </h3>
            <span className="settings-row-desc">
              {t("settings.remote.devicesSubtitle")}
            </span>
          </div>
          {(activeDevices.length > 0 || revokedDevices.length > 0) && (
            <div className="settings-row-control settings-inline-actions">
              {revokedDevices.length > 0 && (
                <Button
                  variant="ghost"
                  disabled={deleting}
                  aria-label={t("settings.remote.clearRevokedAria")}
                  onClick={() => void handleClearRevoked()}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  {t("settings.remote.clearRevoked")}
                </Button>
              )}
              {activeDevices.length > 0 && (
                <Button
                  variant="danger"
                  aria-label={t("settings.remote.revokeAllAria")}
                  onClick={() => setRevokeAllOpen(true)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  {t("settings.remote.revokeAll")}
                </Button>
              )}
            </div>
          )}
        </div>

        {sortedDevices.length === 0 ? (
          <p className="custom-acp-empty">
            {t("settings.remote.devicesEmpty")}
          </p>
        ) : (
          <div className="remote-device-list">
            {sortedDevices.map((device) => {
              const revoked = device.revokedAt !== null;
              const statusState = revoked
                ? "revoked"
                : device.online
                  ? "online"
                  : "offline";
              return (
                <article
                  key={device.id}
                  className="remote-device-card"
                  data-revoked={revoked ? "true" : "false"}
                >
                  <div className="remote-device-main">
                    <div className="remote-device-title-row">
                      <span className="remote-device-icon">
                        <PlatformIcon platform={device.platform} />
                      </span>
                      <strong className="remote-device-name">
                        {device.name}
                      </strong>
                      <span className="remote-device-platform">
                        {t(platformLabelKey(device.platform))}
                      </span>
                      {device.appVersion && (
                        <span className="remote-device-version">
                          {t("settings.remote.deviceVersion", {
                            version: device.appVersion,
                          })}
                        </span>
                      )}
                      <span
                        className="remote-device-status"
                        data-state={statusState}
                      >
                        {statusState === "online" && (
                          <span
                            className="remote-device-status-dot"
                            aria-hidden="true"
                          />
                        )}
                        {statusState === "revoked"
                          ? t("settings.remote.deviceStatusRevoked")
                          : statusState === "online"
                            ? t("settings.remote.deviceStatusOnline")
                            : t("settings.remote.deviceStatusOffline")}
                      </span>
                    </div>
                    <div className="remote-device-meta">
                      <span>
                        {t("settings.remote.deviceCreatedAt", {
                          time: formatDeviceTimestamp(device.createdAt, locale),
                        })}
                      </span>
                      <span>·</span>
                      <span>
                        {revoked && device.revokedAt
                          ? t("settings.remote.deviceRevokedAt", {
                              time: formatDeviceTimestamp(
                                device.revokedAt,
                                locale,
                              ),
                            })
                          : t("settings.remote.deviceLastSeen", {
                              time: formatRelativeTime(
                                device.lastSeenAt,
                                undefined,
                                locale,
                              ),
                            })}
                      </span>
                    </div>
                  </div>
                  {!revoked ? (
                    <Button
                      variant="ghost"
                      aria-label={t("settings.remote.revokeDeviceAria", {
                        name: device.name,
                      })}
                      onClick={() => setRevokeTarget(device)}
                    >
                      {t("settings.remote.revokeDevice")}
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      disabled={deleting}
                      aria-label={t("settings.remote.deleteDeviceAria", {
                        name: device.name,
                      })}
                      onClick={() => void handleDeleteDevice(device)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      {t("settings.remote.deleteDevice")}
                    </Button>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* QR Pairing Modal */}
      <Dialog.Root
        open={pairDialogOpen}
        onOpenChange={(open) => {
          setPairDialogOpen(open);
          if (!open) {
            setTicket(null);
            setPairingError(null);
          }
        }}
      >
        <Dialog.Content className="remote-pair-dialog">
          <Dialog.Title>{t("settings.remote.pairDialogTitle")}</Dialog.Title>
          <Dialog.Description>
            {t("settings.remote.pairDialogDesc")}
          </Dialog.Description>

          {pairingError ? (
            <div className="settings-danger-banner" role="alert">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>{pairingError}</span>
            </div>
          ) : pairingLoading && !ticket ? (
            <div className="remote-pair-loading" role="status">
              <RefreshCw
                size={18}
                className="settings-spin"
                aria-hidden="true"
              />
              <span>{t("settings.remote.pairLoading")}</span>
            </div>
          ) : ticket && qrDataUrl ? (
            <div className="remote-pair-body">
              <div
                className="remote-qr-stage"
                data-expired={ticketExpired ? "true" : "false"}
              >
                <div className="remote-qr-frame">
                  <img
                    src={qrDataUrl}
                    alt={t("settings.remote.pairQrAlt")}
                    className="remote-qr-img"
                    width={220}
                    height={220}
                  />
                </div>
                <div
                  className="remote-pair-countdown"
                  data-expired={ticketExpired ? "true" : "false"}
                  role="status"
                >
                  {ticketExpired
                    ? t("settings.remote.pairExpired")
                    : t("settings.remote.pairCountdown", {
                        time: formatCountdown(remainingSecs),
                      })}
                </div>
              </div>

              <div className="remote-pair-secret-group">
                <div className="remote-pair-field">
                  <span className="remote-pair-field-label">
                    {t("settings.remote.pairCodeLabel")}
                  </span>
                  <div className="remote-pair-copy-row">
                    <code className="remote-pair-code">{ticket.code}</code>
                    <Button
                      aria-label={t("settings.remote.copyCode")}
                      onClick={() => void handleCopyCode()}
                    >
                      <Copy size={13} aria-hidden="true" />
                      {t("settings.remote.copyCode")}
                    </Button>
                  </div>
                </div>

                <div className="remote-pair-field">
                  <span className="remote-pair-field-label">
                    {t("settings.remote.pairUriLabel")}
                  </span>
                  <div className="remote-pair-copy-row">
                    <code className="remote-pair-uri" title={ticket.uri}>
                      {ticket.uri}
                    </code>
                    <Button
                      variant="ghost"
                      aria-label={t("settings.remote.copyUri")}
                      onClick={() => void handleCopyUri()}
                    >
                      <Copy size={13} aria-hidden="true" />
                      {t("settings.remote.copyUri")}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          <div className="remote-dialog-actions">
            <Button
              variant={ticketExpired ? "primary" : "default"}
              disabled={pairingLoading}
              onClick={() => void issuePairingTicket()}
            >
              <RefreshCw
                size={13}
                className={pairingLoading ? "settings-spin" : undefined}
                aria-hidden="true"
              />
              {pairingLoading
                ? t("settings.remote.refreshingCode")
                : t("settings.remote.refreshCode")}
            </Button>
            <Dialog.Close asChild>
              <Button variant="ghost">
                {t("settings.remote.closeDialog")}
              </Button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      {/* Single device revoke confirmation */}
      <Dialog.Root
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
      >
        <Dialog.Content className="remote-confirm-dialog">
          <Dialog.Title>
            {revokeTarget
              ? t("settings.remote.revokeDeviceTitle", {
                  name: revokeTarget.name,
                })
              : ""}
          </Dialog.Title>
          <Dialog.Description>
            {t("settings.remote.revokeDeviceDesc")}
          </Dialog.Description>
          <div className="remote-dialog-actions">
            <Dialog.Close asChild>
              <Button variant="ghost" disabled={revoking}>
                {t("common.cancel")}
              </Button>
            </Dialog.Close>
            <Button
              variant="danger"
              disabled={revoking}
              onClick={() => void handleConfirmRevokeDevice()}
            >
              {t("settings.remote.revokeDeviceConfirm")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      {/* Revoke all devices confirmation */}
      <Dialog.Root open={revokeAllOpen} onOpenChange={setRevokeAllOpen}>
        <Dialog.Content className="remote-confirm-dialog">
          <Dialog.Title>{t("settings.remote.revokeAllTitle")}</Dialog.Title>
          <Dialog.Description>
            {t("settings.remote.revokeAllDesc", {
              count: activeDevices.length,
            })}
          </Dialog.Description>
          <div className="remote-dialog-actions">
            <Dialog.Close asChild>
              <Button variant="ghost" disabled={revoking}>
                {t("common.cancel")}
              </Button>
            </Dialog.Close>
            <Button
              variant="danger"
              disabled={revoking}
              onClick={() => void handleConfirmRevokeAll()}
            >
              {t("settings.remote.revokeAllConfirm")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </section>
  );
}
