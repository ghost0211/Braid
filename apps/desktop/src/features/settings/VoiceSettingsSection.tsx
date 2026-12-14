import type {
  VoiceConfig,
  VoiceEngine,
  VoiceProbeResult,
} from "@braid/protocol-ts";
import {
  AlertCircle,
  CheckCircle2,
  LoaderCircle,
  Mic,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button, Input, Select, Switch, toast } from "../../components/ui";
import { type MessageKey, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { promptError } from "../composer/prompt";
import { notifyVoiceConfigChanged } from "../composer/voice-recorder";
import "./voice-settings.css";

const AUTO_LANGUAGE_VALUE = "__auto__";

const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  enabled: true,
  engine: "openaiApi",
  apiBaseUrl: "https://api.openai.com/v1",
  apiModel: "whisper-1",
  apiKeyEnv: "OPENAI_API_KEY",
  language: null,
  whisperCliPath: null,
  whisperModelPath: null,
};

const ENGINE_OPTIONS: readonly {
  value: VoiceEngine;
  titleKey: MessageKey;
  descKey: MessageKey;
}[] = [
  {
    value: "openaiApi",
    titleKey: "settings.voice.engineOpenaiTitle",
    descKey: "settings.voice.engineOpenaiDesc",
  },
  {
    value: "whisperCli",
    titleKey: "settings.voice.engineWhisperTitle",
    descKey: "settings.voice.engineWhisperDesc",
  },
];

const API_PRESETS: readonly {
  id: string;
  labelKey: MessageKey;
  apiBaseUrl: string;
  apiModel: string;
  apiKeyEnv: string;
}[] = [
  {
    id: "openai",
    labelKey: "settings.voice.presetOpenai",
    apiBaseUrl: "https://api.openai.com/v1",
    apiModel: "whisper-1",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  {
    id: "groq",
    labelKey: "settings.voice.presetGroq",
    apiBaseUrl: "https://api.groq.com/openai/v1",
    apiModel: "whisper-large-v3-turbo",
    apiKeyEnv: "GROQ_API_KEY",
  },
  {
    id: "siliconflow",
    labelKey: "settings.voice.presetSiliconflow",
    apiBaseUrl: "https://api.siliconflow.cn/v1",
    apiModel: "FunAudioLLM/SenseVoiceSmall",
    apiKeyEnv: "SILICONFLOW_API_KEY",
  },
  {
    id: "local",
    labelKey: "settings.voice.presetLocal",
    apiBaseUrl: "http://127.0.0.1:8000/v1",
    apiModel: "whisper-1",
    apiKeyEnv: "",
  },
];

function sameVoiceConfig(a: VoiceConfig, b: VoiceConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.engine === b.engine &&
    a.apiBaseUrl === b.apiBaseUrl &&
    a.apiModel === b.apiModel &&
    a.apiKeyEnv === b.apiKeyEnv &&
    (a.language ?? null) === (b.language ?? null) &&
    (a.whisperCliPath ?? null) === (b.whisperCliPath ?? null) &&
    (a.whisperModelPath ?? null) === (b.whisperModelPath ?? null)
  );
}

/** Voice input configuration & readiness diagnostics embedded at the bottom of GeneralSection. */
export function VoiceSettingsSection() {
  const t = useT();
  const [config, setConfig] = useState<VoiceConfig>(DEFAULT_VOICE_CONFIG);
  const [persisted, setPersisted] = useState<VoiceConfig>(DEFAULT_VOICE_CONFIG);
  const [probe, setProbe] = useState<VoiceProbeResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const runProbe = useCallback(
    async (target: VoiceConfig, surfaceError: boolean) => {
      setProbing(true);
      try {
        const result = await api.voiceProbe(target);
        setProbe(result);
        return result;
      } catch (failure) {
        if (surfaceError) {
          const message = t("settings.voice.probeFailed", {
            error: promptError(failure),
          });
          setFeedbackError(message);
          toast(message, "error");
        }
        return null;
      } finally {
        setProbing(false);
      }
    },
    [t],
  );

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const loaded = await api.voiceConfigGet();
        const probeResult = await api.voiceProbe(loaded).catch(() => null);
        if (!active) return;
        setConfig(loaded);
        setPersisted(loaded);
        if (probeResult) {
          setProbe(probeResult);
        }
      } catch {
        // Keep defaults if initial load fails.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const persistConfig = useCallback(
    async (next: VoiceConfig, showSavedToast: boolean) => {
      setSaving(true);
      setFeedbackError(null);
      try {
        const saved = await api.voiceConfigSet(next);
        setConfig(saved);
        setPersisted(saved);
        notifyVoiceConfigChanged(saved);
        if (showSavedToast) {
          toast(t("settings.voice.savedToast"), "info");
        }
        void runProbe(saved, false);
        return saved;
      } catch (failure) {
        const message = t("settings.voice.saveFailed", {
          error: promptError(failure),
        });
        setFeedbackError(message);
        toast(message, "error");
        return null;
      } finally {
        setSaving(false);
      }
    },
    [runProbe, t],
  );

  const dirty = !sameVoiceConfig(config, persisted);

  const languageOptions = [
    { value: AUTO_LANGUAGE_VALUE, label: t("settings.voice.languageAuto") },
    { value: "zh", label: t("settings.voice.languageZh") },
    { value: "en", label: t("settings.voice.languageEn") },
  ];
  if (
    config.language &&
    !languageOptions.some((opt) => opt.value === config.language)
  ) {
    languageOptions.push({
      value: config.language,
      label: config.language,
    });
  }

  const trimmedEnv = config.apiKeyEnv.trim();
  const envBadgeState =
    trimmedEnv.length === 0
      ? "no-auth"
      : probe && probe.engine === "openaiApi"
        ? probe.apiKeyEnvSet
          ? "set"
          : "missing"
        : null;

  const modelBadgeState =
    probe && probe.engine === "whisperCli"
      ? probe.modelExists
        ? "found"
        : "missing"
      : null;

  return (
    <fieldset
      className="settings-group voice-settings-group"
      data-setting="voiceInput"
      aria-labelledby="voice-settings-heading"
    >
      <div className="settings-row">
        <div className="settings-row-info">
          <label
            className="settings-row-label settings-row-label--with-icon"
            id="voice-settings-heading"
            htmlFor="setting-voice-enabled"
          >
            <Mic
              size={14}
              className="settings-row-label-icon"
              aria-hidden="true"
            />
            <span>{t("settings.voice.title")}</span>
          </label>
          <span className="settings-row-desc">{t("settings.voice.desc")}</span>
        </div>
        <div className="settings-row-control">
          <Switch
            id="setting-voice-enabled"
            aria-label={t("settings.voice.enableLabel")}
            checked={config.enabled}
            disabled={saving}
            onCheckedChange={(checked) => {
              const next = { ...config, enabled: checked };
              setConfig(next);
              void persistConfig(next, false);
            }}
          />
        </div>
      </div>

      <div className="settings-row settings-row--stacked">
        <div className="settings-row-info">
          <span className="settings-row-label">
            {t("settings.voice.engineLabel")}
          </span>
          <span className="settings-row-desc">
            {t("settings.voice.engineDesc")}
          </span>
        </div>
        <div
          className="settings-segmented settings-segmented--two"
          role="radiogroup"
          aria-label={t("settings.voice.engineLabel")}
        >
          {ENGINE_OPTIONS.map((option) => {
            const active = config.engine === option.value;
            return (
              <label
                key={option.value}
                className="settings-segment"
                data-active={active}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name="voice-engine"
                  value={option.value}
                  checked={active}
                  disabled={saving}
                  onChange={() => {
                    const next: VoiceConfig = {
                      ...config,
                      engine: option.value,
                    };
                    setConfig(next);
                    void persistConfig(next, false);
                  }}
                />
                <span className="settings-segment-title">
                  {t(option.titleKey)}
                </span>
                <span className="settings-segment-desc">
                  {t(option.descKey)}
                </span>
              </label>
            );
          })}
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-info">
          <span className="settings-row-label">
            {t("settings.voice.languageLabel")}
          </span>
          <span className="settings-row-desc">
            {t("settings.voice.languageDesc")}
          </span>
        </div>
        <div className="settings-row-control">
          <Select
            label={t("settings.voice.languageLabel")}
            value={config.language ?? AUTO_LANGUAGE_VALUE}
            options={languageOptions}
            disabled={saving}
            onValueChange={(value) => {
              const next: VoiceConfig = {
                ...config,
                language: value === AUTO_LANGUAGE_VALUE ? null : value,
              };
              setConfig(next);
              void persistConfig(next, false);
            }}
          />
        </div>
      </div>

      {config.engine === "openaiApi" ? (
        <div className="settings-row settings-row--stacked">
          <div className="voice-form-grid">
            <div className="voice-field">
              <div className="voice-field-head">
                <label
                  className="voice-field-label"
                  htmlFor="setting-voice-api-url"
                >
                  {t("settings.voice.apiBaseUrlLabel")}
                </label>
              </div>
              <Input
                id="setting-voice-api-url"
                value={config.apiBaseUrl}
                placeholder={t("settings.voice.apiBaseUrlPlaceholder")}
                onChange={(event) =>
                  setConfig((prev) => ({
                    ...prev,
                    apiBaseUrl: event.target.value,
                  }))
                }
              />
              <span className="voice-field-hint">
                {t("settings.voice.apiBaseUrlDesc")}
              </span>
              <div className="settings-preset-list">
                {API_PRESETS.map((preset) => {
                  const active =
                    config.apiBaseUrl.trim() === preset.apiBaseUrl &&
                    config.apiModel.trim() === preset.apiModel &&
                    config.apiKeyEnv.trim() === preset.apiKeyEnv;
                  return (
                    <Button
                      key={preset.id}
                      type="button"
                      variant={active ? "primary" : "default"}
                      className="settings-preset-btn"
                      disabled={saving}
                      onClick={() => {
                        const next: VoiceConfig = {
                          ...config,
                          apiBaseUrl: preset.apiBaseUrl,
                          apiModel: preset.apiModel,
                          apiKeyEnv: preset.apiKeyEnv,
                        };
                        setConfig(next);
                        void persistConfig(next, false);
                      }}
                    >
                      {t(preset.labelKey)}
                    </Button>
                  );
                })}
              </div>
            </div>

            <div className="voice-field-pair">
              <div className="voice-field">
                <label
                  className="voice-field-label"
                  htmlFor="setting-voice-api-model"
                >
                  {t("settings.voice.apiModelLabel")}
                </label>
                <Input
                  id="setting-voice-api-model"
                  value={config.apiModel}
                  placeholder={t("settings.voice.apiModelPlaceholder")}
                  onChange={(event) =>
                    setConfig((prev) => ({
                      ...prev,
                      apiModel: event.target.value,
                    }))
                  }
                />
              </div>

              <div className="voice-field">
                <div className="voice-field-head">
                  <label
                    className="voice-field-label"
                    htmlFor="setting-voice-api-key-env"
                  >
                    {t("settings.voice.apiKeyEnvLabel")}
                  </label>
                  {envBadgeState && (
                    <span
                      className="voice-status-badge"
                      data-state={envBadgeState}
                    >
                      {envBadgeState === "no-auth"
                        ? t("settings.voice.envBadgeNoAuth")
                        : envBadgeState === "set"
                          ? t("settings.voice.envBadgeSet")
                          : t("settings.voice.envBadgeMissing")}
                    </span>
                  )}
                </div>
                <Input
                  id="setting-voice-api-key-env"
                  className="voice-mono-input"
                  value={config.apiKeyEnv}
                  placeholder={t("settings.voice.apiKeyEnvPlaceholder")}
                  onChange={(event) =>
                    setConfig((prev) => ({
                      ...prev,
                      apiKeyEnv: event.target.value,
                    }))
                  }
                />
              </div>
            </div>

            <span className="voice-field-hint">
              {t("settings.voice.apiKeyEnvDesc")}
            </span>
          </div>
        </div>
      ) : (
        <div className="settings-row settings-row--stacked">
          <div className="voice-form-grid">
            <div className="voice-field">
              <label
                className="voice-field-label"
                htmlFor="setting-voice-whisper-cli"
              >
                {t("settings.voice.whisperCliLabel")}
              </label>
              <Input
                id="setting-voice-whisper-cli"
                className="voice-mono-input"
                value={config.whisperCliPath ?? ""}
                placeholder={t("settings.voice.whisperCliPlaceholder")}
                onChange={(event) =>
                  setConfig((prev) => ({
                    ...prev,
                    whisperCliPath: event.target.value || null,
                  }))
                }
              />
              <span className="voice-field-hint">
                {probe?.engine === "whisperCli" && probe.resolvedExecutable
                  ? t("settings.voice.probeResolvedCli", {
                      path: probe.resolvedExecutable,
                    })
                  : t("settings.voice.whisperCliDesc")}
              </span>
            </div>

            <div className="voice-field">
              <div className="voice-field-head">
                <label
                  className="voice-field-label"
                  htmlFor="setting-voice-whisper-model"
                >
                  {t("settings.voice.whisperModelLabel")}
                </label>
                {modelBadgeState && (
                  <span
                    className="voice-status-badge"
                    data-state={modelBadgeState === "found" ? "set" : "missing"}
                  >
                    {modelBadgeState === "found"
                      ? t("settings.voice.modelBadgeFound")
                      : t("settings.voice.modelBadgeMissing")}
                  </span>
                )}
              </div>
              <Input
                id="setting-voice-whisper-model"
                className="voice-mono-input"
                value={config.whisperModelPath ?? ""}
                placeholder={t("settings.voice.whisperModelPlaceholder")}
                onChange={(event) =>
                  setConfig((prev) => ({
                    ...prev,
                    whisperModelPath: event.target.value || null,
                  }))
                }
              />
              <span className="voice-field-hint">
                {t("settings.voice.whisperModelDesc")}
              </span>
            </div>
          </div>
        </div>
      )}

      <div className="settings-row settings-row--stacked voice-actions-row">
        <div className="voice-actions-bar">
          <Button
            type="button"
            variant={dirty ? "primary" : "default"}
            disabled={saving}
            onClick={() => void persistConfig(config, true)}
          >
            {saving ? t("settings.voice.saving") : t("settings.voice.saveBtn")}
          </Button>
          <Button
            type="button"
            variant="default"
            disabled={probing}
            onClick={() => void runProbe(config, true)}
          >
            {probing ? (
              <LoaderCircle
                size={14}
                className="voice-settings-spinner"
                aria-hidden="true"
              />
            ) : (
              <RefreshCw size={14} aria-hidden="true" />
            )}
            <span>
              {probing
                ? t("settings.voice.probing")
                : t("settings.voice.probeBtn")}
            </span>
          </Button>
        </div>

        {feedbackError && (
          <div className="voice-probe-box" data-state="error" role="status">
            <AlertCircle size={14} aria-hidden="true" />
            <div className="voice-probe-copy">
              <span className="voice-probe-summary">{feedbackError}</span>
            </div>
          </div>
        )}

        {probe && !feedbackError && (
          <div
            className="voice-probe-box"
            data-state={probe.ready ? "ready" : "not-ready"}
            role="status"
          >
            {probe.ready ? (
              <CheckCircle2 size={14} aria-hidden="true" />
            ) : (
              <AlertCircle size={14} aria-hidden="true" />
            )}
            <div className="voice-probe-copy">
              <span className="voice-probe-summary">
                <strong>
                  {probe.ready
                    ? t("settings.voice.probeReady")
                    : t("settings.voice.probeNotReady")}
                </strong>
                {" · "}
                {probe.summary}
              </span>
              {probe.detail && (
                <span className="voice-probe-detail">{probe.detail}</span>
              )}
            </div>
          </div>
        )}
      </div>
    </fieldset>
  );
}
