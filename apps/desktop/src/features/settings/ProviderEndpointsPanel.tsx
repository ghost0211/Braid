import type {
  ProviderConfig,
  ProviderEndpointAuthHeader,
  ProviderEndpointKeySource,
  ProviderEndpointProfile,
  ProviderEndpointSecretStatus,
  ProviderEndpointTestResult,
  ProviderId,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Chip,
  IconButton,
  Input,
  Switch,
  toast,
} from "../../components/ui";
import { useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProviderAuthStore } from "../../stores/provider-auth";
import { useProvidersStore } from "../../stores/providers";
import {
  createEndpointId,
  type EndpointPresetTemplate,
  type EndpointProviderKind,
  presetsForEndpointKind,
} from "./endpoint-presets";
import { useProviderConfigsStore } from "./provider-meta";

interface EndpointDraft {
  id: string;
  isNew: boolean;
  originalBaseUrl: string | null;
  originalEnvVarName: string | null;
  name: string;
  preset: string | null;
  baseUrl: string;
  keySource: ProviderEndpointKeySource;
  envVarName: string;
  authHeader: ProviderEndpointAuthHeader;
  defaultModel: string;
  models: string[];
  sonnetModel: string;
  opusModel: string;
  haikuModel: string;
  disableNonessentialTraffic: boolean;
  /** Ephemeral unsaved API key input (cleared immediately after Keychain save). */
  apiKeyInput: string;
}

function isValidEndpointBaseUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function hasSameUrlOrigin(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).origin === new URL(b.trim()).origin;
  } catch {
    return false;
  }
}

function draftFromPreset(
  preset: EndpointPresetTemplate,
  existing: readonly ProviderEndpointProfile[],
  isRemote: boolean,
  resolveName: (preset: EndpointPresetTemplate) => string,
): EndpointDraft {
  const keySource: ProviderEndpointKeySource =
    isRemote && preset.keySource === "keychain" ? "envVar" : preset.keySource;
  return {
    id: createEndpointId(preset.id, existing),
    isNew: true,
    originalBaseUrl: null,
    originalEnvVarName: null,
    name: resolveName(preset),
    preset: preset.id,
    baseUrl: preset.baseUrl,
    keySource,
    envVarName: preset.envVarName ?? "",
    authHeader: preset.authHeader,
    defaultModel: preset.defaultModel,
    models: [...preset.models],
    sonnetModel: "",
    opusModel: "",
    haikuModel: "",
    disableNonessentialTraffic: preset.disableNonessentialTraffic,
    apiKeyInput: "",
  };
}

function draftFromProfile(
  profile: ProviderEndpointProfile,
  isRemote: boolean,
): EndpointDraft {
  return {
    id: profile.id,
    isNew: false,
    originalBaseUrl: profile.baseUrl,
    originalEnvVarName: profile.envVarName ?? null,
    name: profile.name,
    preset: profile.preset ?? null,
    baseUrl: profile.baseUrl,
    keySource:
      isRemote && profile.keySource === "keychain"
        ? "envVar"
        : profile.keySource,
    envVarName: profile.envVarName ?? "",
    authHeader: profile.authHeader,
    defaultModel: profile.defaultModel ?? "",
    models: [...profile.models],
    sonnetModel: profile.modelMapping?.sonnet ?? "",
    opusModel: profile.modelMapping?.opus ?? "",
    haikuModel: profile.modelMapping?.haiku ?? "",
    disableNonessentialTraffic: profile.disableNonessentialTraffic,
    apiKeyInput: "",
  };
}

function draftToProfile(draft: EndpointDraft): ProviderEndpointProfile {
  const defaultModel = draft.defaultModel.trim() || null;
  const models = draft.models
    .map((m) => m.trim())
    .filter((m, idx, arr) => m.length > 0 && arr.indexOf(m) === idx);
  const sonnet = draft.sonnetModel.trim() || null;
  const opus = draft.opusModel.trim() || null;
  const haiku = draft.haikuModel.trim() || null;
  const modelMapping = sonnet || opus || haiku ? { sonnet, opus, haiku } : null;
  return {
    id: draft.id,
    name: draft.name.trim() || draft.id,
    preset: draft.preset,
    baseUrl: draft.baseUrl.trim().replace(/\/+$/, ""),
    keySource: draft.keySource,
    envVarName: draft.envVarName.trim() || null,
    authHeader: draft.authHeader,
    wireApi: "responses",
    defaultModel,
    models,
    modelMapping,
    disableNonessentialTraffic: draft.disableNonessentialTraffic,
  };
}

/**
 * Structured third-party model / compatible gateway manager for Claude Code and Codex.
 *
 * Uses OS native Keychain + environment-variable reference dual mode so plaintext API keys
 * are never written to SQLite `provider_configs.config_json` or read back via IPC.
 */
export function ProviderEndpointsPanel({
  providerId,
  kind,
  isRemote,
  config,
  disabled,
  onAfterApply,
}: {
  providerId: ProviderId;
  kind: EndpointProviderKind;
  isRemote: boolean;
  config: ProviderConfig;
  disabled: boolean;
  onAfterApply?: () => void;
}) {
  const t = useT();
  const updateConfig = useProviderConfigsStore((state) => state.updateConfig);
  const loadAuthInfo = useProviderAuthStore((state) => state.loadAuthInfo);

  const endpoints = useMemo(() => config.endpoints ?? [], [config.endpoints]);
  const activeEndpointId = config.activeEndpointId ?? null;
  const activeEndpoint = useMemo(
    () => endpoints.find((ep) => ep.id === activeEndpointId) ?? null,
    [activeEndpointId, endpoints],
  );
  const presets = useMemo(() => presetsForEndpointKind(kind), [kind]);

  const [expanded, setExpanded] = useState(() => Boolean(activeEndpointId));
  const [statuses, setStatuses] = useState<
    Record<string, ProviderEndpointSecretStatus>
  >({});
  const [draft, setDraft] = useState<EndpointDraft | null>(null);
  const [newModelInput, setNewModelInput] = useState("");
  const [showMapping, setShowMapping] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] =
    useState<ProviderEndpointTestResult | null>(null);

  const lastProviderIdRef = useRef(providerId);
  const unsavedKeychainIdsRef = useRef<Set<string>>(new Set());

  const cleanupUnsavedKeychainSecrets = useCallback(
    (targetProviderId: ProviderId) => {
      const ids = [...unsavedKeychainIdsRef.current];
      unsavedKeychainIdsRef.current.clear();
      for (const epId of ids) {
        void api
          .providerEndpointSecretDelete(targetProviderId, epId)
          .catch(() => undefined);
      }
    },
    [],
  );

  // Reset editor state ONLY when switching providerId; keep panel open when switching to official/deleting.
  useEffect(() => {
    if (lastProviderIdRef.current !== providerId) {
      cleanupUnsavedKeychainSecrets(lastProviderIdRef.current);
      lastProviderIdRef.current = providerId;
      setDraft(null);
      setTestResult(null);
      setNewModelInput("");
      setShowMapping(false);
      setExpanded(Boolean(activeEndpointId));
    } else if (activeEndpointId) {
      setExpanded(true);
    }
  }, [providerId, activeEndpointId, cleanupUnsavedKeychainSecrets]);

  const draftId = draft?.id ?? null;

  const refreshStatuses = useCallback(async () => {
    const ids = endpoints.map((ep) => ep.id);
    if (draftId && !ids.includes(draftId)) {
      ids.push(draftId);
    }
    if (ids.length === 0) {
      setStatuses({});
      return;
    }
    try {
      const list = await api.providerEndpointSecretStatus(providerId, ids);
      const next: Record<string, ProviderEndpointSecretStatus> = {};
      for (const item of list) {
        next[item.endpointId] = item;
      }
      setStatuses(next);
    } catch {
      // Non-fatal in case provider hasn't initialized yet.
    }
  }, [draftId, endpoints, providerId]);

  useEffect(() => {
    void refreshStatuses();
  }, [refreshStatuses]);

  const refreshProviderState = useCallback(async () => {
    const providersStore = useProvidersStore.getState();
    providersStore.clearModelsCache(providerId);
    await providersStore.probe(providerId).catch(() => undefined);
    await loadAuthInfo(providerId).catch(() => undefined);
    void providersStore.loadModels(providerId, true).catch(() => undefined);
    onAfterApply?.();
  }, [loadAuthInfo, onAfterApply, providerId]);

  const persistEndpoints = async (
    nextEndpoints: ProviderEndpointProfile[],
    nextActiveId: string | null,
  ): Promise<boolean> => {
    setSaving(true);
    try {
      await updateConfig(providerId, {
        endpoints: nextEndpoints,
        activeEndpointId: nextActiveId,
      });
      await refreshProviderState();
      return true;
    } catch (error) {
      reportError(error);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSelectOfficial = async () => {
    if (!activeEndpointId) return;
    const ok = await persistEndpoints(endpoints, null);
    if (ok) toast(t("settings.providers.endpoints.switchedOfficial"));
  };

  const handleSelectThirdPartyMode = () => {
    setExpanded(true);
    if (activeEndpointId) return;
    if (endpoints.length > 0) {
      void persistEndpoints(endpoints, endpoints[0].id).then((ok) => {
        if (ok) {
          toast(
            t("settings.providers.endpoints.switchedEndpoint", {
              name: endpoints[0].name,
            }),
          );
        }
      });
    } else {
      const firstPreset = presets[0];
      if (firstPreset) {
        setDraft(
          draftFromPreset(firstPreset, endpoints, isRemote, (p) =>
            t(p.nameKey),
          ),
        );
        setTestResult(null);
      }
    }
  };

  const handleActivateEndpoint = async (endpoint: ProviderEndpointProfile) => {
    if (activeEndpointId === endpoint.id) return;
    const ok = await persistEndpoints(endpoints, endpoint.id);
    if (ok) {
      toast(
        t("settings.providers.endpoints.switchedEndpoint", {
          name: endpoint.name,
        }),
      );
    }
  };

  const handleDeleteEndpoint = async (endpoint: ProviderEndpointProfile) => {
    const nextEndpoints = endpoints.filter((item) => item.id !== endpoint.id);
    const nextActiveId =
      activeEndpointId === endpoint.id ? null : activeEndpointId;
    const ok = await persistEndpoints(nextEndpoints, nextActiveId);
    if (!ok) return;
    if (draft?.id === endpoint.id) {
      setDraft(null);
      setTestResult(null);
    }
    toast(
      t("settings.providers.endpoints.deletedToast", { name: endpoint.name }),
    );
  };

  const handleStartNew = (preset?: EndpointPresetTemplate) => {
    setExpanded(true);
    cleanupUnsavedKeychainSecrets(providerId);
    const chosen = preset ?? presets[0];
    if (!chosen) return;
    setDraft(draftFromPreset(chosen, endpoints, isRemote, (p) => t(p.nameKey)));
    setTestResult(null);
    setNewModelInput("");
    setShowMapping(false);
  };

  const handleApplyPresetToDraft = (preset: EndpointPresetTemplate) => {
    setDraft((prev) => {
      if (!prev)
        return draftFromPreset(preset, endpoints, isRemote, (p) =>
          t(p.nameKey),
        );
      const keySource: ProviderEndpointKeySource =
        isRemote && preset.keySource === "keychain"
          ? "envVar"
          : preset.keySource;
      const nextId = prev.isNew
        ? createEndpointId(preset.id, endpoints)
        : prev.id;
      if (prev.isNew && nextId !== prev.id) {
        cleanupUnsavedKeychainSecrets(providerId);
      }
      return {
        ...prev,
        id: nextId,
        name: t(preset.nameKey),
        preset: preset.id,
        baseUrl: preset.baseUrl,
        keySource,
        envVarName: preset.envVarName ?? prev.envVarName,
        authHeader: preset.authHeader,
        defaultModel: preset.defaultModel,
        models: [...preset.models],
        sonnetModel: "",
        opusModel: "",
        haikuModel: "",
        disableNonessentialTraffic: preset.disableNonessentialTraffic,
      };
    });
    setTestResult(null);
  };

  const handleAddModelTag = (modelId: string) => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    setDraft((prev) => {
      if (!prev) return prev;
      if (prev.models.some((m) => m.toLowerCase() === trimmed.toLowerCase())) {
        return prev.defaultModel ? prev : { ...prev, defaultModel: trimmed };
      }
      return {
        ...prev,
        defaultModel: prev.defaultModel.trim() ? prev.defaultModel : trimmed,
        models: [...prev.models, trimmed],
      };
    });
  };

  const handleRemoveModelTag = (modelId: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const nextModels = prev.models.filter((m) => m !== modelId);
      const nextDefault =
        prev.defaultModel === modelId
          ? (nextModels[0] ?? "")
          : prev.defaultModel;
      return {
        ...prev,
        defaultModel: nextDefault,
        models: nextModels,
      };
    });
  };

  const handleSaveKeychainSecret = async () => {
    if (!draft) return;
    const secret = draft.apiKeyInput.trim();
    if (!secret) {
      toast(t("settings.providers.endpoints.keyEmpty"), "error");
      return;
    }
    setSaving(true);
    try {
      const status = await api.providerEndpointSecretSet(
        providerId,
        draft.id,
        secret,
      );
      if (draft.isNew) {
        unsavedKeychainIdsRef.current.add(draft.id);
      }
      setStatuses((prev) => ({ ...prev, [draft.id]: status }));
      setDraft((prev) => (prev ? { ...prev, apiKeyInput: "" } : prev));
      toast(t("settings.providers.endpoints.keySaved"));
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  };

  const handleClearKeychainSecret = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      const status = await api.providerEndpointSecretDelete(
        providerId,
        draft.id,
      );
      unsavedKeychainIdsRef.current.delete(draft.id);
      setStatuses((prev) => ({ ...prev, [draft.id]: status }));
      toast(t("settings.providers.endpoints.keyCleared"));
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  };

  const handleTestEndpoint = async () => {
    if (!draft) return;
    const profile = draftToProfile(draft);
    if (!profile.baseUrl) {
      toast(t("settings.providers.endpoints.baseUrlRequired"), "error");
      return;
    }
    if (!isValidEndpointBaseUrl(profile.baseUrl)) {
      toast(t("settings.providers.endpoints.baseUrlInvalid"), "error");
      return;
    }
    const overrideKey = draft.apiKeyInput.trim() || null;
    if (
      !isRemote &&
      !draft.isNew &&
      profile.keySource === "keychain" &&
      !overrideKey &&
      draft.originalBaseUrl &&
      !hasSameUrlOrigin(draft.originalBaseUrl, profile.baseUrl)
    ) {
      toast(t("settings.providers.endpoints.keyEmpty"), "error");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.providerEndpointTest({
        providerId,
        endpoint: profile,
        apiKeyOverride: overrideKey,
      });
      setTestResult(result);
    } catch (error) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        statusCode: null,
        models: [],
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveDraft = async (activate: boolean) => {
    if (!draft) return;
    const profile = draftToProfile(draft);
    if (!isValidEndpointBaseUrl(profile.baseUrl)) {
      toast(t("settings.providers.endpoints.baseUrlInvalid"), "error");
      return;
    }
    if (
      profile.keySource === "envVar" &&
      (!profile.envVarName ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(profile.envVarName))
    ) {
      toast(t("settings.providers.endpoints.envVarInvalid"), "error");
      return;
    }

    setSaving(true);
    try {
      // Save unsaved Keychain API key first (if entered) before activating runtime config.
      if (
        !isRemote &&
        profile.keySource === "keychain" &&
        draft.apiKeyInput.trim().length > 0
      ) {
        const status = await api.providerEndpointSecretSet(
          providerId,
          profile.id,
          draft.apiKeyInput.trim(),
        );
        setStatuses((prev) => ({ ...prev, [profile.id]: status }));
      }

      const nextEndpoints = draft.isNew
        ? [...endpoints, profile]
        : endpoints.map((item) => (item.id === profile.id ? profile : item));
      const nextActiveId = activate ? profile.id : activeEndpointId;

      await updateConfig(providerId, {
        endpoints: nextEndpoints,
        activeEndpointId: nextActiveId,
      });
      unsavedKeychainIdsRef.current.delete(profile.id);
      await refreshProviderState();
      setDraft(null);
      setTestResult(null);
      toast(
        activate
          ? t("settings.providers.endpoints.savedAndActivated", {
              name: profile.name,
            })
          : t("settings.providers.endpoints.savedToast", {
              name: profile.name,
            }),
      );
    } catch (error) {
      reportError(error);
    } finally {
      setSaving(false);
    }
  };

  const draftSecretStatus = draft ? statuses[draft.id] : undefined;

  return (
    <div
      className="provider-endpoints-section"
      data-testid="provider-endpoints-section"
    >
      <div className="provider-endpoints-header">
        <button
          type="button"
          className="provider-config-toggle"
          aria-expanded={expanded}
          disabled={disabled}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} aria-hidden="true" />
          )}
          <Globe size={13} aria-hidden="true" />
          <span>{t("settings.providers.endpoints.heading")}</span>
          <Chip className="provider-endpoints-mode-chip">
            {activeEndpoint
              ? t("settings.providers.endpoints.activeBadge", {
                  name: activeEndpoint.name,
                })
              : t("settings.providers.endpoints.officialBadge")}
          </Chip>
        </button>

        <div
          className="provider-endpoints-mode-switch"
          role="tablist"
          aria-label={t("settings.providers.endpoints.modeAria")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={!activeEndpoint}
            className="provider-endpoints-mode-btn"
            data-active={!activeEndpoint}
            disabled={disabled || saving}
            onClick={() => void handleSelectOfficial()}
          >
            {t("settings.providers.endpoints.modeOfficial")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={Boolean(activeEndpoint)}
            className="provider-endpoints-mode-btn"
            data-active={Boolean(activeEndpoint)}
            disabled={disabled || saving}
            onClick={handleSelectThirdPartyMode}
          >
            {t("settings.providers.endpoints.modeThirdParty")}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="provider-endpoints-panel">
          <p className="provider-endpoints-hint">
            {kind === "codex"
              ? t("settings.providers.endpoints.codexHint")
              : t("settings.providers.endpoints.claudeHint")}
          </p>

          {endpoints.length > 0 && (
            <ul
              className="provider-endpoints-list"
              aria-label={t("settings.providers.endpoints.listAria")}
            >
              {endpoints.map((ep) => {
                const isActive = activeEndpointId === ep.id;
                const status = statuses[ep.id];
                const credBadge =
                  ep.keySource === "none"
                    ? t("settings.providers.endpoints.credNone")
                    : ep.keySource === "envVar"
                      ? ep.envVarName
                        ? `$${ep.envVarName}`
                        : t("settings.providers.endpoints.credEnvUnset")
                      : status?.hasKeychainSecret
                        ? t("settings.providers.endpoints.credKeychainSet")
                        : t("settings.providers.endpoints.credKeychainMissing");

                return (
                  <li
                    key={ep.id}
                    className="provider-endpoint-item"
                    data-active={isActive}
                  >
                    <button
                      type="button"
                      className="provider-endpoint-select"
                      disabled={disabled || saving}
                      onClick={() => void handleActivateEndpoint(ep)}
                    >
                      <span
                        className="provider-endpoint-radio"
                        data-checked={isActive}
                        aria-hidden="true"
                      >
                        {isActive && <Check size={10} />}
                      </span>
                      <div className="provider-endpoint-summary">
                        <div className="provider-endpoint-title-row">
                          <strong className="provider-endpoint-name">
                            {ep.name}
                          </strong>
                          {isActive && (
                            <Chip className="provider-endpoint-active-chip">
                              {t("settings.providers.endpoints.inUse")}
                            </Chip>
                          )}
                          <Chip className="provider-endpoint-cred-chip">
                            <KeyRound size={10} aria-hidden="true" />
                            {credBadge}
                          </Chip>
                        </div>
                        <div className="provider-endpoint-sub">
                          <code>{ep.baseUrl}</code>
                          {ep.defaultModel && (
                            <span className="provider-endpoint-model-tag">
                              {ep.defaultModel}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                    <div className="provider-endpoint-item-actions">
                      <IconButton
                        label={t("settings.providers.endpoints.editAria", {
                          name: ep.name,
                        })}
                        disabled={disabled || saving}
                        onClick={() => {
                          setDraft(draftFromProfile(ep, isRemote));
                          setTestResult(null);
                          setNewModelInput("");
                          setShowMapping(Boolean(ep.modelMapping));
                        }}
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        label={t("settings.providers.endpoints.deleteAria", {
                          name: ep.name,
                        })}
                        disabled={disabled || saving}
                        onClick={() => void handleDeleteEndpoint(ep)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </IconButton>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {!draft && (
            <div className="provider-endpoints-toolbar">
              <Button
                type="button"
                disabled={disabled || saving}
                onClick={() => handleStartNew()}
              >
                <Plus size={13} aria-hidden="true" />
                {t("settings.providers.endpoints.addProfile")}
              </Button>
              {endpoints.length === 0 && (
                <div className="provider-endpoints-quick-presets">
                  {presets.slice(0, 5).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="provider-endpoint-preset-chip"
                      disabled={disabled || saving}
                      onClick={() => handleStartNew(preset)}
                    >
                      {t(preset.labelKey)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {draft && (
            <div
              className="provider-endpoint-editor"
              data-testid="provider-endpoint-editor"
            >
              <div className="provider-endpoint-editor-head">
                <strong>
                  {draft.isNew
                    ? t("settings.providers.endpoints.editorAddTitle")
                    : t("settings.providers.endpoints.editorEditTitle", {
                        name: draft.name,
                      })}
                </strong>
                <IconButton
                  label={t("common.close")}
                  onClick={() => {
                    cleanupUnsavedKeychainSecrets(providerId);
                    setDraft(null);
                    setTestResult(null);
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </IconButton>
              </div>

              <div className="provider-endpoint-presets-row">
                <span className="provider-endpoint-field-label">
                  {t("settings.providers.endpoints.presetsLabel")}
                </span>
                <div className="provider-endpoints-quick-presets">
                  {presets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="provider-endpoint-preset-chip"
                      data-active={draft.preset === preset.id}
                      onClick={() => handleApplyPresetToDraft(preset)}
                    >
                      {t(preset.labelKey)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="provider-endpoint-grid">
                <div className="provider-endpoint-field">
                  <label
                    className="provider-endpoint-field-label"
                    htmlFor={`ep-name-${draft.id}`}
                  >
                    {t("settings.providers.endpoints.nameLabel")}
                  </label>
                  <Input
                    id={`ep-name-${draft.id}`}
                    value={draft.name}
                    placeholder={t(
                      "settings.providers.endpoints.namePlaceholder",
                    )}
                    onChange={(event) =>
                      setDraft((prev) =>
                        prev ? { ...prev, name: event.target.value } : prev,
                      )
                    }
                  />
                </div>

                <div className="provider-endpoint-field">
                  <label
                    className="provider-endpoint-field-label"
                    htmlFor={`ep-url-${draft.id}`}
                  >
                    {t("settings.providers.endpoints.baseUrlLabel")}
                  </label>
                  <Input
                    id={`ep-url-${draft.id}`}
                    value={draft.baseUrl}
                    placeholder={
                      kind === "claude"
                        ? "https://api.deepseek.com/anthropic"
                        : "https://openrouter.ai/api/v1"
                    }
                    onChange={(event) =>
                      setDraft((prev) =>
                        prev ? { ...prev, baseUrl: event.target.value } : prev,
                      )
                    }
                  />
                </div>
              </div>

              {/* API Key Source (Option A: OS Keychain + EnvVar dual mode) */}
              <div className="provider-endpoint-field">
                <span className="provider-endpoint-field-label">
                  {t("settings.providers.endpoints.keySourceLabel")}
                </span>
                <div className="provider-endpoint-seg-row">
                  {!isRemote && (
                    <button
                      type="button"
                      className="provider-endpoint-seg-btn"
                      data-active={draft.keySource === "keychain"}
                      onClick={() =>
                        setDraft((prev) =>
                          prev ? { ...prev, keySource: "keychain" } : prev,
                        )
                      }
                    >
                      <ShieldCheck size={12} aria-hidden="true" />
                      {t("settings.providers.endpoints.keySourceKeychain")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="provider-endpoint-seg-btn"
                    data-active={draft.keySource === "envVar"}
                    onClick={() =>
                      setDraft((prev) =>
                        prev ? { ...prev, keySource: "envVar" } : prev,
                      )
                    }
                  >
                    <KeyRound size={12} aria-hidden="true" />
                    {t("settings.providers.endpoints.keySourceEnvVar")}
                  </button>
                  <button
                    type="button"
                    className="provider-endpoint-seg-btn"
                    data-active={draft.keySource === "none"}
                    onClick={() =>
                      setDraft((prev) =>
                        prev ? { ...prev, keySource: "none" } : prev,
                      )
                    }
                  >
                    {t("settings.providers.endpoints.keySourceNone")}
                  </button>
                </div>
                {isRemote && (
                  <p className="provider-endpoint-subnote">
                    {t("settings.providers.endpoints.remoteKeyNotice")}
                  </p>
                )}
              </div>

              {draft.keySource === "keychain" && !isRemote && (
                <div className="provider-endpoint-field">
                  <div className="provider-endpoint-key-row">
                    <Input
                      className="provider-endpoint-key-input"
                      type="password"
                      autoComplete="off"
                      aria-label={t("settings.providers.endpoints.apiKeyLabel")}
                      value={draft.apiKeyInput}
                      placeholder={
                        draftSecretStatus?.hasKeychainSecret
                          ? t(
                              "settings.providers.endpoints.keyStoredPlaceholder",
                            )
                          : t(
                              "settings.providers.endpoints.keyInputPlaceholder",
                            )
                      }
                      onChange={(event) =>
                        setDraft((prev) =>
                          prev
                            ? { ...prev, apiKeyInput: event.target.value }
                            : prev,
                        )
                      }
                    />
                    <Button
                      type="button"
                      disabled={saving || !draft.apiKeyInput.trim()}
                      onClick={() => void handleSaveKeychainSecret()}
                    >
                      {t("settings.providers.endpoints.saveKey")}
                    </Button>
                    {draftSecretStatus?.hasKeychainSecret && (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => void handleClearKeychainSecret()}
                      >
                        {t("settings.providers.endpoints.clearKey")}
                      </Button>
                    )}
                  </div>
                  <p className="provider-endpoint-subnote">
                    {draftSecretStatus?.hasKeychainSecret
                      ? t("settings.providers.endpoints.keychainStoredNote")
                      : t("settings.providers.endpoints.keychainSecurityNote")}
                  </p>
                </div>
              )}

              {draft.keySource === "envVar" && (
                <div className="provider-endpoint-field">
                  <div className="provider-endpoint-key-row">
                    <Input
                      className="provider-endpoint-key-input"
                      aria-label={t("settings.providers.endpoints.envVarLabel")}
                      value={draft.envVarName}
                      placeholder="DEEPSEEK_API_KEY"
                      onChange={(event) =>
                        setDraft((prev) =>
                          prev
                            ? { ...prev, envVarName: event.target.value }
                            : prev,
                        )
                      }
                    />
                    {!isRemote &&
                      !draft.isNew &&
                      draft.envVarName.trim() &&
                      draft.envVarName.trim() ===
                        (draft.originalEnvVarName ?? "").trim() && (
                        <Chip>
                          {draftSecretStatus?.envVarPresent
                            ? t("settings.providers.endpoints.envDetected")
                            : t("settings.providers.endpoints.envNotDetected")}
                        </Chip>
                      )}
                  </div>
                  <p className="provider-endpoint-subnote">
                    {isRemote
                      ? t("settings.providers.endpoints.envVarRemoteNote")
                      : t("settings.providers.endpoints.envVarLocalNote")}
                  </p>
                </div>
              )}

              {/* Claude-specific auth header + nonessential traffic toggle */}
              {kind === "claude" && (
                <div className="provider-endpoint-claude-opts">
                  <div className="provider-endpoint-field">
                    <span className="provider-endpoint-field-label">
                      {t("settings.providers.endpoints.authHeaderLabel")}
                    </span>
                    <div className="provider-endpoint-seg-row">
                      <button
                        type="button"
                        className="provider-endpoint-seg-btn"
                        data-active={draft.authHeader === "authToken"}
                        onClick={() =>
                          setDraft((prev) =>
                            prev ? { ...prev, authHeader: "authToken" } : prev,
                          )
                        }
                      >
                        ANTHROPIC_AUTH_TOKEN
                      </button>
                      <button
                        type="button"
                        className="provider-endpoint-seg-btn"
                        data-active={draft.authHeader === "apiKey"}
                        onClick={() =>
                          setDraft((prev) =>
                            prev ? { ...prev, authHeader: "apiKey" } : prev,
                          )
                        }
                      >
                        ANTHROPIC_API_KEY
                      </button>
                    </div>
                  </div>

                  <div className="provider-endpoint-switch-row">
                    <div>
                      <span className="provider-endpoint-field-label">
                        {t("settings.providers.endpoints.disableTrafficLabel")}
                      </span>
                      <p className="provider-endpoint-subnote">
                        {t("settings.providers.endpoints.disableTrafficDesc")}
                      </p>
                    </div>
                    <Switch
                      aria-label={t(
                        "settings.providers.endpoints.disableTrafficLabel",
                      )}
                      checked={draft.disableNonessentialTraffic}
                      onCheckedChange={(checked) =>
                        setDraft((prev) =>
                          prev
                            ? { ...prev, disableNonessentialTraffic: checked }
                            : prev,
                        )
                      }
                    />
                  </div>
                </div>
              )}

              {/* Default model + selectable models + /models connectivity test */}
              <div className="provider-endpoint-grid">
                <div className="provider-endpoint-field">
                  <label
                    className="provider-endpoint-field-label"
                    htmlFor={`ep-def-model-${draft.id}`}
                  >
                    {t("settings.providers.endpoints.defaultModelLabel")}
                  </label>
                  <Input
                    id={`ep-def-model-${draft.id}`}
                    value={draft.defaultModel}
                    placeholder={
                      kind === "claude" ? "deepseek-chat" : "openai/gpt-4.1"
                    }
                    onChange={(event) =>
                      setDraft((prev) =>
                        prev
                          ? { ...prev, defaultModel: event.target.value }
                          : prev,
                      )
                    }
                  />
                </div>

                <div className="provider-endpoint-field">
                  <label
                    className="provider-endpoint-field-label"
                    htmlFor={`ep-add-model-${draft.id}`}
                  >
                    {t("settings.providers.endpoints.addModelLabel")}
                  </label>
                  <div className="provider-endpoint-key-row">
                    <Input
                      id={`ep-add-model-${draft.id}`}
                      className="provider-endpoint-key-input"
                      value={newModelInput}
                      placeholder={t(
                        "settings.providers.endpoints.addModelPlaceholder",
                      )}
                      onChange={(event) => setNewModelInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          handleAddModelTag(newModelInput);
                          setNewModelInput("");
                        }
                      }}
                    />
                    <Button
                      type="button"
                      disabled={!newModelInput.trim()}
                      onClick={() => {
                        handleAddModelTag(newModelInput);
                        setNewModelInput("");
                      }}
                    >
                      <Plus size={12} aria-hidden="true" />
                      {t("settings.providers.endpoints.addModelBtn")}
                    </Button>
                  </div>
                </div>
              </div>

              {draft.models.length > 0 && (
                <div className="provider-endpoint-models-chips">
                  {draft.models.map((modelId) => {
                    const isDef = draft.defaultModel.trim() === modelId;
                    return (
                      <span
                        key={modelId}
                        className="provider-endpoint-model-pill"
                        data-default={isDef}
                      >
                        <button
                          type="button"
                          className="provider-endpoint-model-pill-main"
                          title={t(
                            "settings.providers.endpoints.setDefaultModelTitle",
                          )}
                          onClick={() =>
                            setDraft((prev) =>
                              prev ? { ...prev, defaultModel: modelId } : prev,
                            )
                          }
                        >
                          {modelId}
                          {isDef && (
                            <span className="provider-endpoint-default-dot">
                              ★
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="provider-endpoint-model-pill-del"
                          aria-label={t(
                            "settings.providers.endpoints.removeModelAria",
                            { model: modelId },
                          )}
                          onClick={() => handleRemoveModelTag(modelId)}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              {/* Optional Claude Sonnet/Opus/Haiku alias mapping */}
              {kind === "claude" && (
                <div className="provider-endpoint-mapping">
                  <button
                    type="button"
                    className="provider-config-toggle"
                    aria-expanded={showMapping}
                    onClick={() => setShowMapping((prev) => !prev)}
                  >
                    {showMapping ? (
                      <ChevronDown size={13} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={13} aria-hidden="true" />
                    )}
                    <span>
                      {t("settings.providers.endpoints.mappingToggle")}
                    </span>
                  </button>
                  {showMapping && (
                    <div className="provider-endpoint-mapping-grid">
                      <div className="provider-endpoint-field">
                        <label
                          className="provider-endpoint-field-label"
                          htmlFor={`ep-sonnet-${draft.id}`}
                        >
                          {t("settings.providers.endpoints.mapSonnet")}
                        </label>
                        <Input
                          id={`ep-sonnet-${draft.id}`}
                          value={draft.sonnetModel}
                          placeholder={draft.defaultModel || "deepseek-chat"}
                          onChange={(event) =>
                            setDraft((prev) =>
                              prev
                                ? { ...prev, sonnetModel: event.target.value }
                                : prev,
                            )
                          }
                        />
                      </div>
                      <div className="provider-endpoint-field">
                        <label
                          className="provider-endpoint-field-label"
                          htmlFor={`ep-opus-${draft.id}`}
                        >
                          {t("settings.providers.endpoints.mapOpus")}
                        </label>
                        <Input
                          id={`ep-opus-${draft.id}`}
                          value={draft.opusModel}
                          placeholder={
                            draft.defaultModel || "deepseek-reasoner"
                          }
                          onChange={(event) =>
                            setDraft((prev) =>
                              prev
                                ? { ...prev, opusModel: event.target.value }
                                : prev,
                            )
                          }
                        />
                      </div>
                      <div className="provider-endpoint-field">
                        <label
                          className="provider-endpoint-field-label"
                          htmlFor={`ep-haiku-${draft.id}`}
                        >
                          {t("settings.providers.endpoints.mapHaiku")}
                        </label>
                        <Input
                          id={`ep-haiku-${draft.id}`}
                          value={draft.haikuModel}
                          placeholder={draft.defaultModel || "deepseek-chat"}
                          onChange={(event) =>
                            setDraft((prev) =>
                              prev
                                ? { ...prev, haikuModel: event.target.value }
                                : prev,
                            )
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Connectivity test + discovered models */}
              <div className="provider-endpoint-test-bar">
                <Button
                  type="button"
                  disabled={testing || saving || !draft.baseUrl.trim()}
                  onClick={() => void handleTestEndpoint()}
                >
                  {testing ? (
                    <Loader2
                      size={13}
                      className="settings-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <PlugZap size={13} aria-hidden="true" />
                  )}
                  {testing
                    ? t("settings.providers.endpoints.testing")
                    : t("settings.providers.endpoints.testAndFetch")}
                </Button>
              </div>

              {testResult && (
                <div
                  className="provider-endpoint-test-result"
                  data-ok={testResult.ok}
                  role="status"
                >
                  <div className="provider-endpoint-test-head">
                    {testResult.ok ? (
                      <CheckCircle2 size={14} aria-hidden="true" />
                    ) : (
                      <AlertCircle size={14} aria-hidden="true" />
                    )}
                    <span>{testResult.message}</span>
                  </div>
                  {testResult.models.length > 0 && (
                    <div className="provider-endpoint-discovered">
                      <div className="provider-endpoint-discovered-bar">
                        <span>
                          {t("settings.providers.endpoints.discoveredLabel", {
                            count: testResult.models.length,
                          })}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => {
                            for (const m of testResult.models.slice(0, 12)) {
                              handleAddModelTag(m);
                            }
                          }}
                        >
                          {t("settings.providers.endpoints.importModels")}
                        </Button>
                      </div>
                      <div className="provider-endpoints-quick-presets">
                        {testResult.models.slice(0, 24).map((m) => {
                          const added = draft.models.some(
                            (existing) =>
                              existing.toLowerCase() === m.toLowerCase(),
                          );
                          return (
                            <button
                              key={m}
                              type="button"
                              className="provider-endpoint-preset-chip"
                              data-active={added}
                              onClick={() =>
                                added
                                  ? handleRemoveModelTag(m)
                                  : handleAddModelTag(m)
                              }
                            >
                              {added ? "✓ " : "+ "}
                              {m}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="provider-endpoint-editor-footer">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    cleanupUnsavedKeychainSecrets(providerId);
                    setDraft(null);
                    setTestResult(null);
                  }}
                >
                  {t("common.cancel")}
                </Button>
                <div className="provider-endpoint-editor-actions">
                  <Button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveDraft(false)}
                  >
                    {t("settings.providers.endpoints.saveOnly")}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={saving}
                    onClick={() => void handleSaveDraft(true)}
                  >
                    {saving
                      ? t("common.saving")
                      : t("settings.providers.endpoints.saveAndActivate")}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
