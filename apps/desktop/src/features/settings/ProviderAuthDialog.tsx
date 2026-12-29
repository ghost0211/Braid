import type {
  ProviderAuthInfo,
  ProviderAuthLoginEvent,
  ProviderAuthLoginMethod,
  ProviderAuthLoginStartResult,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  Terminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Chip,
  Dialog,
  Input,
  ProviderDot,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProviderAuthStore } from "../../stores/provider-auth";
import { useProvidersStore } from "../../stores/providers";
import "../terminal/terminal.css";
import { openExternalPreviewUrl } from "../preview/url";
import type { XtermHandle } from "../terminal/xterm";
import { copyTextToClipboard } from "./provider-meta";

const ANSI_ESCAPE_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal ANSI SGR/CSI escape codes before scanning URLs or rendering fallback logs
  /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const AUTH_URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, "");
}

function extractLastAuthUrl(text: string): string | null {
  const cleanedText = stripAnsi(text).replace(
    /(https?:\/\/[^\s"'<>)\]]+)\r?\n([^\s"'<>)\]]+)/gi,
    "$1$2",
  );
  const matches = cleanedText.match(AUTH_URL_RE);
  if (!matches || matches.length === 0) return null;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const cleaned = matches[i].replace(/[.,;:!?]+$/, "");
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return cleaned;
      }
    } catch {
      // Ignore malformed URLs in partial terminal chunks.
    }
  }
  return null;
}

type FlowPhase = "idle" | "starting" | "active" | "success" | "error";

/**
 * Unified `/login` & `/logout` dialog for built-in agents (local and SSH remote).
 * Supports Codex native OAuth / DeviceCode flows, embedded interactive PTY login,
 * and safe pool-draining logout without ever reading or storing credential files.
 */
export function ProviderAuthDialog() {
  const t = useT();
  const request = useProviderAuthStore((state) => state.request);
  const close = useProviderAuthStore((state) => state.close);
  const loadAuthInfo = useProviderAuthStore((state) => state.loadAuthInfo);
  const setAuthSource = useProviderAuthStore((state) => state.setAuthSource);
  const providers = useProvidersStore((state) => state.providers);

  const provider = useMemo(
    () =>
      request
        ? (providers.find((item) => item.id === request.providerId) ?? null)
        : null,
    [providers, request],
  );

  const [authInfo, setAuthInfo] = useState<ProviderAuthInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [method, setMethod] = useState<ProviderAuthLoginMethod>("default");
  const [target, setTarget] = useState("");
  const [phase, setPhase] = useState<FlowPhase>("idle");
  const [startResult, setStartResult] =
    useState<ProviderAuthLoginStartResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [plainOutput, setPlainOutput] = useState("");
  const [detectedUrl, setDetectedUrl] = useState<string | null>(null);
  const [ptyFallback, setPtyFallback] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const activeSessionIdRef = useRef<string | null>(null);
  const activeTerminalIdRef = useRef<string | null>(null);
  const xtermHostRef = useRef<HTMLDivElement | null>(null);
  const xtermRef = useRef<XtermHandle | null>(null);
  const pendingOutputRef = useRef<string[]>([]);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  const disposeXterm = useCallback(() => {
    if (xtermRef.current) {
      xtermRef.current.dispose();
      xtermRef.current = null;
    }
    pendingOutputRef.current = [];
  }, []);

  const cancelActiveSession = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    activeSessionIdRef.current = null;
    activeTerminalIdRef.current = null;
    if (sid) {
      await api.providerAuthLoginCancel(sid).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onBeforeUnload = () => {
      void cancelActiveSession();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("beforeunload", onBeforeUnload);
      void cancelActiveSession();
      disposeXterm();
    };
  }, [cancelActiveSession, disposeXterm]);

  const refreshProviderAfterAuth = useCallback(
    async (
      providerId: string,
      updated?: typeof provider,
      authSource?: string | null,
    ) => {
      const store = useProvidersStore.getState();
      if (updated) {
        store.upsertProvider(updated);
      } else {
        await store.probe(providerId).catch(() => undefined);
      }
      if (authSource !== undefined) {
        setAuthSource(providerId, authSource);
      } else {
        await loadAuthInfo(providerId);
      }
      store.clearModelsCache(providerId);
      void store.loadModels(providerId, true).catch(() => undefined);
      void store.loadUsage(providerId).catch(() => undefined);
    },
    [loadAuthInfo, setAuthSource],
  );

  const startLogin = useCallback(
    async (
      providerId: string,
      chosenMethod: ProviderAuthLoginMethod,
      chosenTarget: string,
    ) => {
      const seq = ++requestSeqRef.current;
      await cancelActiveSession();
      disposeXterm();
      setPhase("starting");
      setStartResult(null);
      setErrorMessage(null);
      setSuccessMessage(null);
      setPlainOutput("");
      setDetectedUrl(null);
      setPtyFallback(false);

      // Guard against fast-exit events arriving over the Channel before `invoke` resolves.
      let settled = false;

      const handleEvent = (event: ProviderAuthLoginEvent) => {
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        if (event.type === "output") {
          if (xtermRef.current) {
            xtermRef.current.write(event.data);
          } else {
            pendingOutputRef.current.push(event.data);
          }
          setPlainOutput((prev) => {
            const next = `${prev}${stripAnsi(event.data)}`.slice(-16_000);
            const url = extractLastAuthUrl(next);
            if (url) setDetectedUrl(url);
            return next;
          });
          return;
        }
        if (event.type === "exited") {
          activeTerminalIdRef.current = null;
          return;
        }
        if (event.type === "completed") {
          settled = true;
          activeSessionIdRef.current = null;
          activeTerminalIdRef.current = null;
          if (event.success) {
            setPhase("success");
            setSuccessMessage(
              tRef.current("settings.providers.auth.loginSuccess"),
            );
            void refreshProviderAfterAuth(
              providerId,
              event.provider ?? null,
              event.authSource ?? null,
            );
            toast(tRef.current("settings.providers.auth.loginSuccessToast"));
          } else {
            setPhase("error");
            setErrorMessage(
              event.error ??
                tRef.current("settings.providers.auth.loginFailed"),
            );
            if (event.provider) {
              void refreshProviderAfterAuth(
                providerId,
                event.provider,
                event.authSource ?? null,
              );
            }
          }
        }
      };

      try {
        const res = await api.providerAuthLoginStart(
          providerId,
          {
            method: chosenMethod,
            target: chosenTarget.trim() || null,
            cols: 96,
            rows: 22,
          },
          handleEvent,
        );
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          if ("sessionId" in res && res.sessionId) {
            void api
              .providerAuthLoginCancel(res.sessionId)
              .catch(() => undefined);
          }
          return;
        }
        setStartResult(res);
        if (settled) {
          return;
        }
        if (res.kind === "completed") {
          settled = true;
          setPhase("success");
          setSuccessMessage(
            res.output ?? tRef.current("settings.providers.auth.loginSuccess"),
          );
          void refreshProviderAfterAuth(providerId, res.provider);
          toast(tRef.current("settings.providers.auth.loginSuccessToast"));
          return;
        }
        activeSessionIdRef.current = res.sessionId;
        if (res.kind === "pty") {
          activeTerminalIdRef.current = res.terminalId;
        }
        setPhase("active");
        if (res.kind === "oAuth") {
          void openExternalPreviewUrl(res.authUrl).catch(() => undefined);
        }
      } catch (error) {
        if (!mountedRef.current || requestSeqRef.current !== seq || settled) {
          return;
        }
        setPhase("error");
        setErrorMessage(
          error instanceof Error
            ? error.message
            : typeof error === "object" &&
                error !== null &&
                "message" in error &&
                typeof (error as { message?: unknown }).message === "string"
              ? (error as { message: string }).message
              : String(error),
        );
      }
    },
    [cancelActiveSession, disposeXterm, refreshProviderAfterAuth],
  );

  // Initialize state whenever a new auth dialog request opens.
  useEffect(() => {
    if (!request) {
      requestSeqRef.current += 1;
      void cancelActiveSession();
      disposeXterm();
      setAuthInfo(null);
      setPhase("idle");
      setStartResult(null);
      setErrorMessage(null);
      setSuccessMessage(null);
      setPlainOutput("");
      setDetectedUrl(null);
      setLoggingOut(false);
      return;
    }

    let cancelled = false;
    setLoadingInfo(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    setStartResult(null);
    setPhase("idle");
    setTarget(request.initialTarget?.trim() ?? "");

    void loadAuthInfo(request.providerId)
      .then((info) => {
        if (cancelled) return;
        setAuthInfo(info);
        setLoadingInfo(false);
        if (!info) return;

        const defaultMethod: ProviderAuthLoginMethod =
          info.loginMode === "native"
            ? info.isRemote
              ? "deviceCode"
              : "browser"
            : "terminal";
        setMethod(defaultMethod);

        const presetTarget =
          request.initialTarget?.trim() ||
          (info.requiresTarget ? (info.targetSuggestions?.[0] ?? "") : "");
        if (presetTarget) setTarget(presetTarget);

        if (
          request.action === "login" &&
          info.supportsLogin &&
          (!info.requiresTarget || Boolean(request.initialTarget?.trim()))
        ) {
          void startLogin(request.providerId, defaultMethod, presetTarget);
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadingInfo(false);
        setPhase("error");
        setErrorMessage(String(error));
      });

    return () => {
      cancelled = true;
    };
  }, [cancelActiveSession, disposeXterm, loadAuthInfo, request, startLogin]);

  // Mount xterm.js lazily whenever a PTY login session becomes active.
  useEffect(() => {
    if (startResult?.kind !== "pty") return;
    const host = xtermHostRef.current;
    if (!host) return;

    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;
    const terminalId = startResult.terminalId;

    void import("../terminal/xterm")
      .then(({ createXterm }) => {
        if (disposed || !xtermHostRef.current) return;
        const handle = createXterm({
          onData: (data) => {
            if (activeTerminalIdRef.current === terminalId) {
              void api.terminalWrite(terminalId, data).catch(() => undefined);
            }
          },
          onResize: (cols, rows) => {
            if (activeTerminalIdRef.current === terminalId) {
              void api
                .terminalResize(terminalId, cols, rows)
                .catch(() => undefined);
            }
          },
        });
        xtermRef.current = handle;
        xtermHostRef.current.innerHTML = "";
        xtermHostRef.current.appendChild(handle.element);
        for (const chunk of pendingOutputRef.current) {
          handle.write(chunk);
        }
        pendingOutputRef.current = [];
        handle.fit();
        handle.focus();
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => handle.fit());
          resizeObserver.observe(xtermHostRef.current);
        }
      })
      .catch(() => {
        if (!disposed) setPtyFallback(true);
      });

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      disposeXterm();
    };
  }, [disposeXterm, startResult]);

  if (!request) return null;

  const displayName = provider?.displayName || request.providerId;
  const isLogin = request.action === "login";
  const showNativeMethodTabs =
    isLogin &&
    authInfo?.loginMode === "native" &&
    authInfo.providerId !== "mock";

  const handleClose = () => {
    if (loggingOut) return;
    void cancelActiveSession();
    close();
  };

  const handleSwitchMethod = (nextMethod: ProviderAuthLoginMethod) => {
    setMethod(nextMethod);
    if (request) {
      void startLogin(request.providerId, nextMethod, target);
    }
  };

  const handleCopyCommand = async () => {
    const rawCmd =
      startResult?.kind === "pty"
        ? startResult.commandDisplay
        : authInfo?.loginCommand;
    if (!rawCmd) return;
    const trimmedTarget = target.trim();
    const cmd =
      authInfo?.requiresTarget && trimmedTarget
        ? rawCmd.replace("<provider>", trimmedTarget)
        : rawCmd;
    const copied = await copyTextToClipboard(cmd);
    if (copied) {
      toast(t("settings.providers.copiedLogin", { cmd }));
    } else {
      toast(t("common.copyFailed"), "error");
    }
  };

  const handleOpenExternalTerminal = async () => {
    try {
      await api.providerAuthOpenExternalTerminal(
        request.providerId,
        target.trim() || null,
      );
      toast(t("settings.providers.auth.openedExternalTerminal"));
    } catch (error) {
      reportError(error);
    }
  };

  const handleConfirmLogout = async () => {
    setLoggingOut(true);
    setErrorMessage(null);
    try {
      const res = await api.providerAuthLogout(
        request.providerId,
        authInfo?.requiresTarget ? target.trim() || null : null,
      );
      await refreshProviderAfterAuth(
        request.providerId,
        res.provider,
        res.authSource ?? null,
      );
      toast(
        res.output ||
          t("settings.providers.auth.logoutSuccessToast", {
            name: displayName,
          }),
      );
      close();
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : typeof error === "object" &&
              error !== null &&
              "message" in error &&
              typeof (error as { message?: unknown }).message === "string"
            ? (error as { message: string }).message
            : String(error),
      );
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <Dialog.Content className="provider-auth-dialog">
        <Dialog.Title>
          {isLogin
            ? t("settings.providers.auth.loginTitle", { name: displayName })
            : t("settings.providers.auth.logoutTitle", { name: displayName })}
        </Dialog.Title>
        <Dialog.Description>
          {isLogin
            ? t("settings.providers.auth.loginDesc")
            : t("settings.providers.auth.logoutDesc")}
        </Dialog.Description>
        <div className="provider-auth-body" data-testid="provider-auth-dialog">
          <div className="provider-auth-identity">
            <ProviderDot provider={request.providerId} />
            <strong>{displayName}</strong>
            <Chip>{request.providerId}</Chip>
            {authInfo?.authSource && (
              <Chip className="provider-auth-source-chip">
                {authInfo.authSource}
              </Chip>
            )}
          </div>

          {loadingInfo ? (
            <div className="provider-auth-loading">
              <Loader2 size={15} className="settings-spin" aria-hidden="true" />
              <span>{t("settings.providers.auth.loadingInfo")}</span>
            </div>
          ) : isLogin ? (
            <>
              {authInfo && !authInfo.supportsLogin && (
                <div className="provider-auth-banner" data-tone="error">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>{t("settings.providers.auth.unsupportedLogin")}</span>
                </div>
              )}

              {showNativeMethodTabs && (
                <div
                  className="provider-auth-methods"
                  role="tablist"
                  aria-label={t("settings.providers.auth.methodAria")}
                >
                  {!authInfo.isRemote && (
                    <button
                      type="button"
                      role="tab"
                      className="provider-auth-method-btn"
                      aria-selected={
                        method === "browser" || method === "default"
                      }
                      data-active={method === "browser" || method === "default"}
                      onClick={() => handleSwitchMethod("browser")}
                    >
                      <LogIn size={13} aria-hidden="true" />
                      {t("settings.providers.auth.methodBrowser")}
                    </button>
                  )}
                  <button
                    type="button"
                    role="tab"
                    className="provider-auth-method-btn"
                    aria-selected={method === "deviceCode"}
                    data-active={method === "deviceCode"}
                    onClick={() => handleSwitchMethod("deviceCode")}
                  >
                    <KeyRound size={13} aria-hidden="true" />
                    {t("settings.providers.auth.methodDeviceCode")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className="provider-auth-method-btn"
                    aria-selected={method === "terminal"}
                    data-active={method === "terminal"}
                    onClick={() => handleSwitchMethod("terminal")}
                  >
                    <Terminal size={13} aria-hidden="true" />
                    {t("settings.providers.auth.methodTerminal")}
                  </button>
                </div>
              )}

              {authInfo?.requiresTarget && (
                <div className="provider-auth-target-box">
                  <label
                    className="provider-auth-label"
                    htmlFor="provider-auth-target"
                  >
                    {t("settings.providers.auth.targetLabel")}
                  </label>
                  <div className="provider-auth-target-chips">
                    {(authInfo.targetSuggestions ?? []).map((slug) => (
                      <button
                        key={slug}
                        type="button"
                        className="provider-auth-chip-btn"
                        data-active={target.trim() === slug}
                        onClick={() => setTarget(slug)}
                      >
                        {slug}
                      </button>
                    ))}
                  </div>
                  <div className="provider-auth-target-row">
                    <Input
                      id="provider-auth-target"
                      value={target}
                      onChange={(event) => setTarget(event.target.value)}
                      placeholder={t(
                        "settings.providers.auth.targetPlaceholder",
                      )}
                    />
                    <Button
                      variant="primary"
                      disabled={!target.trim() || phase === "starting"}
                      onClick={() =>
                        void startLogin(request.providerId, method, target)
                      }
                    >
                      <LogIn size={13} aria-hidden="true" />
                      {t("settings.providers.auth.startLogin")}
                    </Button>
                  </div>
                </div>
              )}

              {phase === "starting" && (
                <div className="provider-auth-loading">
                  <Loader2
                    size={15}
                    className="settings-spin"
                    aria-hidden="true"
                  />
                  <span>{t("settings.providers.auth.startingLogin")}</span>
                </div>
              )}

              {startResult?.kind === "oAuth" && phase === "active" && (
                <div
                  className="provider-auth-card"
                  data-testid="provider-auth-oauth"
                >
                  <div className="provider-auth-status-row">
                    <Loader2
                      size={15}
                      className="settings-spin"
                      aria-hidden="true"
                    />
                    <span>{t("settings.providers.auth.waitingBrowser")}</span>
                  </div>
                  <code className="provider-auth-url">
                    {startResult.authUrl}
                  </code>
                  <div className="provider-auth-card-actions">
                    <Button
                      variant="primary"
                      onClick={() =>
                        void openExternalPreviewUrl(startResult.authUrl)
                      }
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      {t("settings.providers.auth.openBrowser")}
                    </Button>
                    <Button
                      onClick={async () => {
                        const ok = await copyTextToClipboard(
                          startResult.authUrl,
                        );
                        toast(
                          ok
                            ? t("settings.providers.auth.urlCopied")
                            : t("common.copyFailed"),
                          ok ? "info" : "error",
                        );
                      }}
                    >
                      <Copy size={13} aria-hidden="true" />
                      {t("settings.providers.auth.copyUrl")}
                    </Button>
                  </div>
                </div>
              )}

              {startResult?.kind === "deviceCode" && phase === "active" && (
                <div
                  className="provider-auth-card"
                  data-testid="provider-auth-device-code"
                >
                  <div className="provider-auth-status-row">
                    <Loader2
                      size={15}
                      className="settings-spin"
                      aria-hidden="true"
                    />
                    <span>
                      {t("settings.providers.auth.waitingDeviceCode")}
                    </span>
                  </div>
                  <div className="provider-auth-device-code-row">
                    <code className="provider-auth-device-code">
                      {startResult.userCode}
                    </code>
                    <Button
                      onClick={async () => {
                        const ok = await copyTextToClipboard(
                          startResult.userCode,
                        );
                        toast(
                          ok
                            ? t("settings.providers.auth.codeCopied")
                            : t("common.copyFailed"),
                          ok ? "info" : "error",
                        );
                      }}
                    >
                      <Copy size={13} aria-hidden="true" />
                      {t("settings.providers.auth.copyCode")}
                    </Button>
                  </div>
                  <div className="provider-auth-card-actions">
                    <Button
                      variant="primary"
                      onClick={() =>
                        void openExternalPreviewUrl(startResult.verificationUrl)
                      }
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      {t("settings.providers.auth.openVerificationPage")}
                    </Button>
                  </div>
                </div>
              )}

              {startResult?.kind === "pty" && (
                <div className="provider-auth-pty-section">
                  <div className="provider-auth-pty-bar">
                    <code className="provider-auth-cmd-inline">
                      {startResult.commandDisplay}
                    </code>
                    {detectedUrl && (
                      <Button
                        variant="primary"
                        onClick={() => void openExternalPreviewUrl(detectedUrl)}
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        {t("settings.providers.auth.openDetectedUrl")}
                      </Button>
                    )}
                  </div>
                  {ptyFallback ? (
                    <pre
                      className="provider-auth-terminal-fallback"
                      data-testid="provider-auth-terminal-fallback"
                    >
                      {plainOutput || t("settings.providers.auth.ptyWaiting")}
                    </pre>
                  ) : (
                    <div
                      ref={xtermHostRef}
                      className="provider-auth-terminal-host"
                      data-testid="provider-auth-terminal"
                    />
                  )}
                </div>
              )}

              {phase === "success" && (
                <div
                  className="provider-auth-banner"
                  data-tone="success"
                  role="status"
                >
                  <CheckCircle2 size={15} aria-hidden="true" />
                  <span>
                    {successMessage ??
                      t("settings.providers.auth.loginSuccess")}
                  </span>
                </div>
              )}

              {phase === "error" && errorMessage && (
                <div
                  className="provider-auth-banner"
                  data-tone="error"
                  role="alert"
                >
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>{errorMessage}</span>
                </div>
              )}

              <div className="provider-auth-footer">
                <div className="provider-auth-footer-left">
                  {authInfo?.supportsLogin && (
                    <>
                      <Button
                        variant="ghost"
                        onClick={() => void handleOpenExternalTerminal()}
                      >
                        <Terminal size={13} aria-hidden="true" />
                        {t("settings.providers.auth.openExternalTerminal")}
                      </Button>
                      <Button
                        variant="ghost"
                        onClick={() => void handleCopyCommand()}
                      >
                        <Copy size={13} aria-hidden="true" />
                        {t("settings.providers.copyLoginCmd")}
                      </Button>
                    </>
                  )}
                </div>
                <div className="provider-auth-footer-right">
                  {phase === "error" && authInfo?.supportsLogin && (
                    <Button
                      onClick={() =>
                        void startLogin(request.providerId, method, target)
                      }
                    >
                      {t("common.retry")}
                    </Button>
                  )}
                  <Button
                    variant={phase === "success" ? "primary" : "ghost"}
                    onClick={handleClose}
                  >
                    {phase === "success" ? t("common.done") : t("common.close")}
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <>
              {authInfo && !authInfo.supportsLogout ? (
                <div className="provider-auth-banner" data-tone="error">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>{t("settings.providers.auth.unsupportedLogout")}</span>
                </div>
              ) : (
                <>
                  {authInfo?.requiresTarget && (
                    <div className="provider-auth-target-box">
                      <label
                        className="provider-auth-label"
                        htmlFor="provider-auth-logout-target"
                      >
                        {t("settings.providers.auth.logoutTargetLabel")}
                      </label>
                      <div className="provider-auth-target-chips">
                        {(authInfo.targetSuggestions ?? []).map((slug) => (
                          <button
                            key={slug}
                            type="button"
                            className="provider-auth-chip-btn"
                            data-active={target.trim() === slug}
                            onClick={() => setTarget(slug)}
                          >
                            {slug}
                          </button>
                        ))}
                      </div>
                      <Input
                        id="provider-auth-logout-target"
                        value={target}
                        onChange={(event) => setTarget(event.target.value)}
                        placeholder={t(
                          "settings.providers.auth.targetPlaceholder",
                        )}
                      />
                    </div>
                  )}

                  <p className="provider-auth-note">
                    {t("settings.providers.auth.logoutWarning", {
                      name: displayName,
                    })}
                  </p>

                  {authInfo?.logoutCommand && (
                    <code className="provider-auth-url">
                      {authInfo.requiresTarget && target.trim()
                        ? authInfo.logoutCommand.replace(
                            "<provider>",
                            target.trim(),
                          )
                        : authInfo.logoutCommand}
                    </code>
                  )}
                </>
              )}

              {errorMessage && (
                <div
                  className="provider-auth-banner"
                  data-tone="error"
                  role="alert"
                >
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>{errorMessage}</span>
                </div>
              )}

              <div className="provider-auth-footer">
                <div />
                <div className="provider-auth-footer-right">
                  <Button
                    variant="ghost"
                    disabled={loggingOut}
                    onClick={handleClose}
                  >
                    {t("common.cancel")}
                  </Button>
                  {authInfo?.supportsLogout && (
                    <Button
                      variant="danger"
                      disabled={
                        loggingOut ||
                        (authInfo.requiresTarget && target.trim().length === 0)
                      }
                      onClick={() => void handleConfirmLogout()}
                    >
                      {loggingOut ? (
                        <Loader2
                          size={13}
                          className="settings-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <LogOut size={13} aria-hidden="true" />
                      )}
                      {loggingOut
                        ? t("settings.providers.auth.loggingOut")
                        : t("settings.providers.auth.confirmLogout")}
                    </Button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
