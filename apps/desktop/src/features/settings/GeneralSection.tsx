import type { ApprovalPolicy, Effort, MergeStrategy } from "@braid/protocol-ts";
import { Globe, ShieldAlert } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { reportError } from "../../app/actions";
import { Button, Input, Select, Switch } from "../../components/ui";
import {
  type Locale,
  type MessageKey,
  normalizeLocale,
  useT,
} from "../../i18n";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import {
  alignEffortForModel,
  effortLabels,
  useProviderModels,
} from "../composer/options";
import { NotificationSettings } from "../notifications/NotificationSettings";
import {
  getLinkOpenMode,
  type LinkOpenMode,
  normalizeLinkOpenMode,
  setLinkOpenMode,
  subscribeLinkOpenMode,
} from "../preview/url";
import { providerStatusLabels } from "./provider-meta";
import { VoiceSettingsSection } from "./VoiceSettingsSection";

const AUTO_PROVIDER_VALUE = "__auto__";
const FOLLOW_DEFAULT_VALUE = "__default__";
const allEfforts = Object.keys(effortLabels) as Effort[];

const approvalOptions: readonly {
  value: ApprovalPolicy;
  labelKey: MessageKey;
  descKey: MessageKey;
}[] = [
  {
    value: "ask",
    labelKey: "approval.policy.ask",
    descKey: "approval.policy.askDesc",
  },
  {
    value: "autoEdit",
    labelKey: "approval.policy.autoEdit",
    descKey: "approval.policy.autoEditDesc",
  },
  {
    value: "fullAuto",
    labelKey: "approval.policy.fullAuto",
    descKey: "approval.policy.fullAutoDesc",
  },
];

const mergeStrategyOptions: readonly {
  value: MergeStrategy;
  labelKey: MessageKey;
}[] = [
  { value: "noFf", labelKey: "settings.general.mergeNoFf" },
  { value: "squash", labelKey: "settings.general.mergeSquash" },
];

const editorPresets: readonly {
  id: string;
  labelKey?: MessageKey;
  label?: string;
  value: string | null;
}[] = [
  {
    id: "system",
    labelKey: "settings.general.editorSystemDefault",
    value: null,
  },
  { id: "vscode", label: "VS Code", value: "code" },
  { id: "antigravity", label: "Antigravity", value: "antigravity" },
  { id: "cursor", label: "Cursor", value: "cursor" },
];

const linkOpenModeOptions: readonly {
  value: LinkOpenMode;
  labelKey: MessageKey;
}[] = [
  {
    value: "localPreview",
    labelKey: "settings.general.linkOpenLocalPreview",
  },
  {
    value: "alwaysPreview",
    labelKey: "settings.general.linkOpenAlwaysPreview",
  },
  {
    value: "system",
    labelKey: "settings.general.linkOpenSystem",
  },
];

const localeOptions: readonly { value: Locale; labelKey: MessageKey }[] = [
  { value: "zh-CN", labelKey: "common.language.zhCN" },
  { value: "en", labelKey: "common.language.en" },
];

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** General preferences section backed by useSettingsStore. */
export function GeneralSection() {
  const t = useT();
  const settings = useSettingsStore((state) => state.settings);
  const save = useSettingsStore((state) => state.save);
  const linkOpenMode = useSyncExternalStore(
    subscribeLinkOpenMode,
    getLinkOpenMode,
    getLinkOpenMode,
  );
  const providers = useProvidersStore((state) => state.providers);
  const { models } = useProviderModels(settings.defaultProvider ?? undefined);

  const [editorDraft, setEditorDraft] = useState(settings.externalEditor ?? "");
  const [concurrencyDraft, setConcurrencyDraft] = useState(
    String(settings.maxConcurrentTasks),
  );
  const [reclaimDraft, setReclaimDraft] = useState(
    String(settings.idleReclaimMinutes),
  );

  const editorTimer = useRef<number | null>(null);
  const pendingEditor = useRef<string | undefined>(undefined);
  const flushEditor = () => {
    if (editorTimer.current !== null) window.clearTimeout(editorTimer.current);
    editorTimer.current = null;
    const value = pendingEditor.current;
    if (value === undefined) return;
    pendingEditor.current = undefined;
    void save({ externalEditor: value.trim() || null }).catch(reportError);
  };

  useEffect(() => {
    if (pendingEditor.current === undefined)
      setEditorDraft(settings.externalEditor ?? "");
  }, [settings.externalEditor]);

  useEffect(
    () => () => {
      if (editorTimer.current !== null)
        window.clearTimeout(editorTimer.current);
      const value = pendingEditor.current;
      if (value !== undefined)
        void save({ externalEditor: value.trim() || null }).catch(reportError);
    },
    [save],
  );

  useEffect(() => {
    setConcurrencyDraft(String(settings.maxConcurrentTasks));
  }, [settings.maxConcurrentTasks]);

  useEffect(() => {
    setReclaimDraft(String(settings.idleReclaimMinutes));
  }, [settings.idleReclaimMinutes]);

  const commit = (patch: Parameters<typeof save>[0]) => {
    void save(patch).catch(reportError);
  };

  const providerOptions: { value: string; label: string }[] = [
    { value: AUTO_PROVIDER_VALUE, label: t("settings.general.autoProvider") },
    ...providers.map((provider) => ({
      value: provider.id,
      label:
        provider.status === "ready"
          ? provider.displayName || provider.id
          : t("settings.general.providerWithStatus", {
              name: provider.displayName || provider.id,
              status: providerStatusLabels[provider.status],
            }),
    })),
  ];

  if (
    settings.defaultProvider &&
    !providerOptions.some((option) => option.value === settings.defaultProvider)
  ) {
    providerOptions.push({
      value: settings.defaultProvider,
      label: settings.defaultProvider,
    });
  }

  const defaultModelId = settings.defaultProvider
    ? settings.defaultModel
    : null;
  const defaultModel = models.find(({ id }) => id === defaultModelId);
  const modelOptions = [
    {
      value: FOLLOW_DEFAULT_VALUE,
      label: t("settings.general.followAgentDefault"),
    },
    ...models.map(({ id, displayName }) => ({ value: id, label: displayName })),
  ];
  if (defaultModelId && !defaultModel) {
    modelOptions.push({
      value: defaultModelId,
      label: t("settings.general.modelUnavailable", { id: defaultModelId }),
    });
  }

  const effortOptions = [
    {
      value: FOLLOW_DEFAULT_VALUE,
      label: t("settings.general.followModelDefault"),
    },
    ...(defaultModel?.efforts ?? allEfforts).map((effort) => ({
      value: effort,
      label: effortLabels[effort],
    })),
  ];
  const effortDisabled = defaultModel?.efforts.length === 0;
  const defaultEffort = defaultModel
    ? alignEffortForModel(settings.defaultEffort, defaultModel)
    : settings.defaultEffort;

  return (
    <section className="settings-section" aria-labelledby="settings-general-h">
      <header className="settings-section-header">
        <h2 id="settings-general-h">{t("settings.general.title")}</h2>
        <p>{t("settings.general.subtitle")}</p>
      </header>

      <fieldset className="settings-group">
        <legend className="settings-row-label">
          {t("settings.general.defaultsLegend")}
        </legend>
        <div data-setting="defaultAgent" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.general.defaultAgent")}
            </span>
            <span className="settings-row-desc">
              {t("settings.general.defaultAgentDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label={t("settings.general.defaultAgent")}
              value={settings.defaultProvider ?? AUTO_PROVIDER_VALUE}
              options={providerOptions}
              onValueChange={(value) =>
                commit({
                  defaultProvider: value === AUTO_PROVIDER_VALUE ? null : value,
                  defaultModel: null,
                })
              }
            />
          </div>
        </div>

        <div data-setting="defaultModel" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.general.defaultModel")}
            </span>
            {!settings.defaultProvider && (
              <span className="settings-row-desc">
                {t("settings.general.defaultModelHint")}
              </span>
            )}
          </div>
          <div className="settings-row-control">
            <Select
              label={t("settings.general.defaultModel")}
              value={defaultModelId ?? FOLLOW_DEFAULT_VALUE}
              options={modelOptions}
              disabled={!settings.defaultProvider}
              onValueChange={(value) => {
                const model = models.find(({ id }) => id === value);
                commit({
                  defaultModel: value === FOLLOW_DEFAULT_VALUE ? null : value,
                  ...(model && {
                    defaultEffort: alignEffortForModel(
                      settings.defaultEffort,
                      model,
                    ),
                  }),
                });
              }}
            />
          </div>
        </div>

        <div data-setting="defaultEffort" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.general.defaultEffort")}
            </span>
            {effortDisabled && (
              <span className="settings-row-desc">
                {t("settings.general.defaultEffortUnsupported")}
              </span>
            )}
          </div>
          <div className="settings-row-control">
            <Select
              label={t("settings.general.defaultEffort")}
              value={defaultEffort ?? FOLLOW_DEFAULT_VALUE}
              options={effortOptions}
              disabled={effortDisabled}
              onValueChange={(value) =>
                commit({
                  defaultEffort:
                    value === FOLLOW_DEFAULT_VALUE ? null : (value as Effort),
                })
              }
            />
          </div>
        </div>
      </fieldset>

      <div className="settings-group">
        <div
          data-setting="defaultApproval"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.general.defaultApproval")}
            </span>
            <span className="settings-row-desc">
              {t("settings.general.defaultApprovalDesc")}
            </span>
          </div>
          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label={t("settings.general.defaultApproval")}
          >
            {approvalOptions.map((option) => {
              const active = settings.defaultApprovalPolicy === option.value;
              return (
                <label
                  key={option.value}
                  className="settings-segment"
                  data-active={active}
                  data-danger={option.value === "fullAuto" || undefined}
                >
                  <input
                    type="radio"
                    className="sr-only"
                    name="default-approval-policy"
                    value={option.value}
                    checked={active}
                    onChange={() =>
                      commit({ defaultApprovalPolicy: option.value })
                    }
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
          {settings.defaultApprovalPolicy === "fullAuto" && (
            <div className="settings-danger-banner" role="alert">
              <ShieldAlert size={15} aria-hidden="true" />
              <span>{t("settings.general.fullAutoAlert")}</span>
            </div>
          )}
        </div>

        <div data-setting="enterSend" className="settings-row">
          <div className="settings-row-info">
            <label className="settings-row-label" htmlFor="setting-enter-send">
              {t("settings.general.enterToSend")}
            </label>
            <span className="settings-row-desc">
              {settings.enterToSend
                ? t("settings.general.enterToSendOn")
                : t("settings.general.enterToSendOff")}
            </span>
          </div>
          <div className="settings-row-control">
            <Switch
              id="setting-enter-send"
              aria-label={t("settings.general.enterToSend")}
              checked={settings.enterToSend}
              onCheckedChange={(checked) => commit({ enterToSend: checked })}
            />
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div data-setting="defaultWorktree" className="settings-row">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-default-use-worktree"
            >
              {t("settings.general.defaultUseWorktree")}
            </label>
            <span className="settings-row-desc">
              {t("settings.general.defaultUseWorktreeDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Switch
              id="setting-default-use-worktree"
              aria-label={t("settings.general.defaultUseWorktree")}
              checked={settings.defaultUseWorktree}
              onCheckedChange={(checked) =>
                commit({ defaultUseWorktree: checked })
              }
            />
          </div>
        </div>

        <div data-setting="defaultMergeStrategy" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.general.defaultMergeStrategy")}
            </span>
            <span className="settings-row-desc">
              {t("settings.general.defaultMergeStrategyDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label={t("settings.general.defaultMergeStrategy")}
              value={settings.defaultMergeStrategy}
              options={mergeStrategyOptions.map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              onValueChange={(value) =>
                commit({ defaultMergeStrategy: value as MergeStrategy })
              }
            />
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div data-setting="closeWindow" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.general.closeWindow")}
            </span>
            <span className="settings-row-desc">
              {t("settings.general.closeWindowDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label={t("settings.general.closeWindow")}
              value={settings.closeToTray ? "tray" : "exit"}
              options={[
                { value: "tray", label: t("settings.general.closeToTray") },
                { value: "exit", label: t("settings.general.closeToExit") },
              ]}
              onValueChange={(value) =>
                commit({ closeToTray: value === "tray" })
              }
            />
          </div>
        </div>

        <div
          data-setting="externalEditor"
          className="settings-row settings-row--stacked"
        >
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-external-editor"
            >
              {t("settings.general.externalEditor")}
            </label>
            <span className="settings-row-desc">
              {t("settings.general.externalEditorDesc")}
            </span>
          </div>
          <div className="settings-editor-field">
            <Input
              id="setting-external-editor"
              placeholder={t("settings.general.externalEditorPlaceholder")}
              value={editorDraft}
              onBlur={flushEditor}
              onChange={(event) => {
                const next = event.target.value;
                setEditorDraft(next);
                pendingEditor.current = next;
                if (editorTimer.current !== null)
                  window.clearTimeout(editorTimer.current);
                editorTimer.current = window.setTimeout(flushEditor, 400);
              }}
            />
            <div className="settings-preset-list">
              {editorPresets.map((preset) => {
                const active =
                  (settings.externalEditor ?? null) === preset.value;
                const label = preset.labelKey
                  ? t(preset.labelKey)
                  : (preset.label ?? "");
                return (
                  <Button
                    key={preset.id}
                    onMouseDown={(event) => event.preventDefault()}
                    variant={active ? "primary" : "default"}
                    className="settings-preset-btn"
                    onClick={() => {
                      setEditorDraft(preset.value ?? "");
                      pendingEditor.current = preset.value ?? "";
                      flushEditor();
                    }}
                  >
                    {label}
                  </Button>
                );
              })}
            </div>
          </div>
        </div>

        <div data-setting="linkOpenMode" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">
              {t("settings.general.linkOpenMode")}
            </span>
            <span className="settings-row-desc">
              {t("settings.general.linkOpenModeDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label={t("settings.general.linkOpenMode")}
              value={linkOpenMode}
              options={linkOpenModeOptions.map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              onValueChange={(value) =>
                setLinkOpenMode(normalizeLinkOpenMode(value))
              }
            />
          </div>
        </div>

        <div data-setting="maxConcurrent" className="settings-row">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-max-concurrent"
            >
              {t("settings.general.maxConcurrent")}
            </label>
            <span
              className="settings-row-desc"
              id="setting-max-concurrent-desc"
            >
              {t("settings.general.maxConcurrentDesc")}
            </span>
          </div>
          <div className="settings-row-control settings-stepper">
            <Button
              aria-label={t("settings.general.decreaseConcurrent")}
              disabled={settings.maxConcurrentTasks <= 0}
              onClick={() =>
                commit({
                  maxConcurrentTasks: clampInt(
                    settings.maxConcurrentTasks - 1,
                    0,
                    20,
                  ),
                })
              }
            >
              −
            </Button>
            <Input
              id="setting-max-concurrent"
              aria-describedby="setting-max-concurrent-desc"
              type="number"
              min={0}
              max={20}
              className="settings-number-input"
              value={concurrencyDraft}
              onChange={(event) => {
                const raw = event.target.value;
                setConcurrencyDraft(raw);
                const parsed = Number(raw);
                if (raw !== "" && Number.isFinite(parsed)) {
                  commit({ maxConcurrentTasks: clampInt(parsed, 0, 20) });
                }
              }}
              onBlur={() => {
                const parsed = Number(concurrencyDraft);
                const clamped =
                  concurrencyDraft !== "" && Number.isFinite(parsed)
                    ? clampInt(parsed, 0, 20)
                    : settings.maxConcurrentTasks;
                setConcurrencyDraft(String(clamped));
                if (clamped !== settings.maxConcurrentTasks) {
                  commit({ maxConcurrentTasks: clamped });
                }
              }}
            />
            <Button
              aria-label={t("settings.general.increaseConcurrent")}
              disabled={settings.maxConcurrentTasks >= 20}
              onClick={() =>
                commit({
                  maxConcurrentTasks: clampInt(
                    settings.maxConcurrentTasks + 1,
                    0,
                    20,
                  ),
                })
              }
            >
              +
            </Button>
          </div>
        </div>

        <div data-setting="idleReclaim" className="settings-row">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-idle-reclaim"
            >
              {t("settings.general.idleReclaim")}
            </label>
            <span className="settings-row-desc">
              {t("settings.general.idleReclaimDesc")}
            </span>
          </div>
          <div className="settings-row-control settings-unit-input">
            <Input
              id="setting-idle-reclaim"
              type="number"
              min={0}
              max={1440}
              className="settings-number-input"
              value={reclaimDraft}
              onChange={(event) => {
                const raw = event.target.value;
                setReclaimDraft(raw);
                const parsed = Number(raw);
                if (raw !== "" && Number.isFinite(parsed)) {
                  commit({ idleReclaimMinutes: clampInt(parsed, 0, 1440) });
                }
              }}
              onBlur={() => {
                const parsed = Number(reclaimDraft);
                const clamped = Number.isFinite(parsed)
                  ? clampInt(parsed, 0, 1440)
                  : settings.idleReclaimMinutes;
                setReclaimDraft(String(clamped));
                if (clamped !== settings.idleReclaimMinutes) {
                  commit({ idleReclaimMinutes: clamped });
                }
              }}
            />
            <span className="settings-unit">
              {t("settings.general.unitMinutes")}
            </span>
          </div>
        </div>

        <div data-setting="locale" className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label settings-row-label--with-icon">
              <Globe
                size={14}
                className="settings-row-label-icon"
                aria-hidden="true"
              />
              <span>{t("settings.general.locale")}</span>
            </span>
            <span className="settings-row-desc">
              {t("settings.general.localeDesc")}
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label={t("settings.general.locale")}
              value={normalizeLocale(settings.locale)}
              options={localeOptions.map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              onValueChange={(value) =>
                commit({ locale: normalizeLocale(value) })
              }
            />
          </div>
        </div>
      </div>
      <NotificationSettings />
      <VoiceSettingsSection />
    </section>
  );
}
