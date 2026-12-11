import type {
  SubscriptionBillingCycle,
  UsageSubscription,
} from "@braid/protocol-ts";
import { X } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import {
  Button,
  Dialog,
  IconButton,
  Input,
  ProviderDot,
  Select,
  Switch,
} from "../../components/ui";
import { useI18n } from "../../i18n";
import { useProvidersStore } from "../../stores/providers";

export type SubscriptionPresetKey =
  | "agy"
  | "codex"
  | "claude"
  | "opencode"
  | "pi"
  | "custom";

interface SubscriptionPresetSpec {
  key: SubscriptionPresetKey;
  name: string;
  providers: string[];
  billingCycle: SubscriptionBillingCycle;
  customHours?: string;
  cycleAnchorDay: string;
  tokenQuotaM: string;
  modelPatterns: string;
}

const PRESETS: readonly SubscriptionPresetSpec[] = [
  {
    key: "agy",
    name: "Google AI Ultra (Antigravity)",
    providers: ["agy"],
    billingCycle: "monthly",
    cycleAnchorDay: "1",
    tokenQuotaM: "80",
    modelPatterns: "",
  },
  {
    key: "codex",
    name: "ChatGPT Pro / Codex",
    providers: ["codex"],
    billingCycle: "weekly",
    cycleAnchorDay: "1",
    tokenQuotaM: "50",
    modelPatterns: "gpt-5",
  },
  {
    key: "claude",
    name: "Claude Code",
    providers: ["claude"],
    billingCycle: "customHours",
    customHours: "5",
    cycleAnchorDay: "1",
    tokenQuotaM: "",
    modelPatterns: "",
  },
  {
    key: "opencode",
    name: "OpenCode Coding Plan",
    providers: ["opencode"],
    billingCycle: "monthly",
    cycleAnchorDay: "1",
    tokenQuotaM: "",
    modelPatterns: "",
  },
  {
    key: "pi",
    name: "Pi Agent / API Plan",
    providers: ["pi"],
    billingCycle: "monthly",
    cycleAnchorDay: "1",
    tokenQuotaM: "",
    modelPatterns: "",
  },
  {
    key: "custom",
    name: "",
    providers: [],
    billingCycle: "monthly",
    cycleAnchorDay: "1",
    tokenQuotaM: "",
    modelPatterns: "",
  },
];
const CORE_PROVIDERS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "agy", label: "Antigravity (agy)" },
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code" },
  { id: "opencode", label: "OpenCode" },
  { id: "pi", label: "Pi Agent" },
];

function parseOptionalNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function tokensToMillionsInput(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || tokens <= 0) return "";
  const millions = tokens / 1_000_000;
  return Number.isInteger(millions)
    ? String(millions)
    : String(Number(millions.toFixed(3)));
}

export interface SubscriptionDialogProps {
  open: boolean;
  editing: UsageSubscription | null;
  initialPreset?: SubscriptionPresetKey | null;
  saving?: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (subscription: UsageSubscription) => Promise<void>;
}

/** Modal dialog for creating or editing a custom subscription billing plan. */
export function SubscriptionDialog({
  open,
  editing,
  initialPreset = null,
  saving = false,
  onOpenChange,
  onSave,
}: SubscriptionDialogProps) {
  const { t } = useI18n();
  const detectedProviders = useProvidersStore((state) => state.providers);

  const [name, setName] = useState("");
  const [accountLabel, setAccountLabel] = useState("");
  const [cycleShortLabel, setCycleShortLabel] = useState("");
  const [billingCycle, setBillingCycle] =
    useState<SubscriptionBillingCycle>("monthly");
  const [cycleAnchorDay, setCycleAnchorDay] = useState("1");
  const [customCycleDays, setCustomCycleDays] = useState("30");
  const [customCycleHours, setCustomCycleHours] = useState("5");
  const [cycleAnchorDate, setCycleAnchorDate] = useState("");
  const [selectedProviders, setSelectedProviders] = useState<string[]>([]);
  const [includeRemote, setIncludeRemote] = useState(true);
  const [modelPatterns, setModelPatterns] = useState("");
  const [tokenQuotaM, setTokenQuotaM] = useState("");
  const [turnQuota, setTurnQuota] = useState("");
  const [manualUsedPercent, setManualUsedPercent] = useState("");
  const [manualUsedTokensM, setManualUsedTokensM] = useState("");
  const [manualNote, setManualNote] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const providerOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of CORE_PROVIDERS) {
      map.set(item.id, item.label);
    }
    for (const p of detectedProviders) {
      if (p.id.startsWith("ssh:") || p.id === "mock") continue;
      if (!map.has(p.id)) {
        map.set(p.id, p.displayName || p.id);
      }
    }
    for (const selected of selectedProviders) {
      if (!map.has(selected)) {
        map.set(selected, selected);
      }
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [detectedProviders, selectedProviders]);

  function applyPreset(key: SubscriptionPresetKey) {
    const spec = PRESETS.find((item) => item.key === key) ?? PRESETS[4];
    setName(spec.name);
    setSelectedProviders([...spec.providers]);
    setBillingCycle(spec.billingCycle);
    setCycleAnchorDay(spec.cycleAnchorDay);
    setCustomCycleDays("30");
    setCustomCycleHours(spec.customHours ?? "5");
    setCycleAnchorDate("");
    setTokenQuotaM(spec.tokenQuotaM);
    setTurnQuota("");
    setModelPatterns(spec.modelPatterns);
    setIncludeRemote(true);
    setFormError(null);
  }

  useEffect(() => {
    if (!open) return;
    setFormError(null);
    if (editing) {
      setName(editing.name);
      setAccountLabel(editing.accountLabel ?? "");
      setCycleShortLabel(editing.cycleShortLabel ?? "");
      setBillingCycle(editing.billingCycle);
      setCycleAnchorDay(String(editing.cycleAnchorDay || 1));
      setCustomCycleDays(String(editing.customCycleDays ?? 30));
      setCustomCycleHours(String(editing.customCycleHours ?? 5));
      setCycleAnchorDate(editing.cycleAnchorDate ?? "");
      setSelectedProviders([...editing.providers]);
      setIncludeRemote(editing.includeRemote);
      setModelPatterns(editing.modelPatterns.join(", "));
      setTokenQuotaM(tokensToMillionsInput(editing.tokenQuota));
      setTurnQuota(
        editing.turnQuota !== null && editing.turnQuota !== undefined
          ? String(editing.turnQuota)
          : "",
      );
      setManualUsedPercent(
        editing.manualUsedPercent !== null &&
          editing.manualUsedPercent !== undefined
          ? String(editing.manualUsedPercent)
          : "",
      );
      setManualUsedTokensM(tokensToMillionsInput(editing.manualUsedTokens));
      setManualNote(editing.manualNote ?? "");
      setEnabled(editing.enabled);
      return;
    }

    if (initialPreset) {
      const spec =
        PRESETS.find((item) => item.key === initialPreset) ?? PRESETS[4];
      setName(spec.name);
      setSelectedProviders([...spec.providers]);
      setAccountLabel("");
      setCycleShortLabel("");
      setBillingCycle(spec.billingCycle);
      setCycleAnchorDay(spec.cycleAnchorDay);
      setCustomCycleDays("30");
      setCustomCycleHours(spec.customHours ?? "5");
      setCycleAnchorDate("");
      setIncludeRemote(true);
      setModelPatterns(spec.modelPatterns);
      setTokenQuotaM(spec.tokenQuotaM);
      setTurnQuota("");
      setManualUsedPercent("");
      setManualUsedTokensM("");
      setManualNote("");
      setEnabled(true);
    } else {
      setName("");
      setSelectedProviders([]);
      setAccountLabel("");
      setCycleShortLabel("");
      setBillingCycle("monthly");
      setCycleAnchorDay("1");
      setCustomCycleDays("30");
      setCustomCycleHours("5");
      setCycleAnchorDate("");
      setIncludeRemote(true);
      setModelPatterns("");
      setTokenQuotaM("");
      setTurnQuota("");
      setManualUsedPercent("");
      setManualUsedTokensM("");
      setManualNote("");
      setEnabled(true);
    }
  }, [open, editing, initialPreset]);

  const cycleOptions = useMemo(
    () => [
      { value: "monthly", label: t("usage.dashboard.sub.cycle.monthly") },
      { value: "quarterly", label: t("usage.dashboard.sub.cycle.quarterly") },
      { value: "yearly", label: t("usage.dashboard.sub.cycle.yearly") },
      { value: "weekly", label: t("usage.dashboard.sub.cycle.weekly") },
      {
        value: "customDays",
        label: t("usage.dashboard.dialog.customDays"),
      },
      {
        value: "customHours",
        label: t("usage.dashboard.dialog.customHoursOption"),
      },
    ],
    [t],
  );

  const weekdayOptions = useMemo(
    () => [
      { value: "1", label: t("usage.dashboard.dialog.weekday.1") },
      { value: "2", label: t("usage.dashboard.dialog.weekday.2") },
      { value: "3", label: t("usage.dashboard.dialog.weekday.3") },
      { value: "4", label: t("usage.dashboard.dialog.weekday.4") },
      { value: "5", label: t("usage.dashboard.dialog.weekday.5") },
      { value: "6", label: t("usage.dashboard.dialog.weekday.6") },
      { value: "7", label: t("usage.dashboard.dialog.weekday.7") },
    ],
    [t],
  );

  function toggleProvider(providerId: string) {
    setSelectedProviders((prev) =>
      prev.includes(providerId)
        ? prev.filter((item) => item !== providerId)
        : [...prev, providerId],
    );
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(t("usage.dashboard.dialog.validationName"));
      return;
    }

    const parsedTokenM = parseOptionalNumber(tokenQuotaM);
    const parsedTurnQuota = parseOptionalNumber(turnQuota);
    const parsedManualPct = parseOptionalNumber(manualUsedPercent);
    const parsedManualTokM = parseOptionalNumber(manualUsedTokensM);
    const parsedAnchorDay = Math.trunc(Number(cycleAnchorDay) || 1);
    const parsedCustomDays = Math.max(
      1,
      Math.trunc(Number(customCycleDays) || 30),
    );
    const parsedCustomHours = Math.trunc(Number(customCycleHours) || 0);
    if (
      billingCycle === "customHours" &&
      (parsedCustomHours < 1 || parsedCustomHours > 8784)
    ) {
      setFormError(t("usage.dashboard.dialog.validationHours"));
      return;
    }
    const trimmedManualNote = manualNote.trim();
    const hasManualInput =
      parsedManualPct !== null ||
      parsedManualTokM !== null ||
      trimmedManualNote.length > 0;

    const payload: UsageSubscription = {
      id: editing?.id ?? "",
      name: trimmedName,
      providers: selectedProviders,
      includeRemote,
      modelPatterns: modelPatterns
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      billingCycle,
      cycleAnchorDay:
        billingCycle === "weekly"
          ? Math.max(1, Math.min(7, parsedAnchorDay))
          : Math.max(1, Math.min(31, parsedAnchorDay)),
      customCycleDays: billingCycle === "customDays" ? parsedCustomDays : null,
      cycleAnchorDate: cycleAnchorDate.trim() || null,
      // Legacy WP-82 fields stay untouched so existing stored plans round-trip unchanged.
      feeAmount: editing?.feeAmount ?? null,
      currency: editing?.currency ?? "USD",
      tokenQuota:
        parsedTokenM !== null && parsedTokenM > 0
          ? Math.round(parsedTokenM * 1_000_000)
          : null,
      turnQuota:
        parsedTurnQuota !== null && parsedTurnQuota > 0
          ? Math.round(parsedTurnQuota)
          : null,
      manualUsedPercent:
        parsedManualPct !== null
          ? Math.max(0, Math.min(100, parsedManualPct))
          : null,
      manualUsedTokens:
        parsedManualTokM !== null && parsedManualTokM > 0
          ? Math.round(parsedManualTokM * 1_000_000)
          : null,
      manualNote: trimmedManualNote || null,
      manualUpdatedAt: hasManualInput
        ? Date.now()
        : (editing?.manualUpdatedAt ?? null),
      enabled,
      accountLabel: accountLabel.trim() || null,
      cycleShortLabel: cycleShortLabel.trim() || null,
      customCycleHours:
        billingCycle === "customHours" ? parsedCustomHours : null,
    };

    try {
      setFormError(null);
      await onSave(payload);
      onOpenChange(false);
    } catch (err) {
      setFormError(
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : t("common.operationFailedRetry"),
      );
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content className="usage-sub-dialog">
        <div className="usage-sub-dialog-header">
          <div>
            <Dialog.Title className="usage-sub-dialog-title">
              {editing
                ? t("usage.dashboard.dialog.editTitle")
                : t("usage.dashboard.dialog.addTitle")}
            </Dialog.Title>
            <Dialog.Description className="usage-sub-dialog-desc">
              {t("usage.dashboard.dialog.desc")}
            </Dialog.Description>
          </div>
          <IconButton
            label={t("common.close")}
            onClick={() => onOpenChange(false)}
          >
            <X size={15} aria-hidden="true" />
          </IconButton>
        </div>

        <form className="usage-sub-form" onSubmit={handleSubmit}>
          {!editing && (
            <div className="usage-sub-presets">
              <span className="usage-sub-field-label">
                {t("usage.dashboard.dialog.presets")}
              </span>
              <div className="usage-sub-preset-row">
                {PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className="usage-preset-chip"
                    onClick={() => applyPreset(preset.key)}
                  >
                    {preset.providers[0] && (
                      <ProviderDot provider={preset.providers[0]} />
                    )}
                    <span>
                      {t(`usage.dashboard.dialog.preset.${preset.key}`)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="usage-sub-field">
            <label htmlFor="usage-sub-name" className="usage-sub-field-label">
              {t("usage.dashboard.dialog.name")}
            </label>
            <Input
              id="usage-sub-name"
              value={name}
              placeholder={t("usage.dashboard.dialog.namePlaceholder")}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className="usage-sub-grid-2">
            <div className="usage-sub-field">
              <label
                htmlFor="usage-sub-account"
                className="usage-sub-field-label"
              >
                {t("usage.dashboard.dialog.accountLabel")}
              </label>
              <Input
                id="usage-sub-account"
                value={accountLabel}
                placeholder={t(
                  "usage.dashboard.dialog.accountLabelPlaceholder",
                )}
                onChange={(event) => setAccountLabel(event.target.value)}
              />
            </div>

            <div className="usage-sub-field">
              <label
                htmlFor="usage-sub-short-label"
                className="usage-sub-field-label"
              >
                {t("usage.dashboard.dialog.cycleShortLabel")}
              </label>
              <Input
                id="usage-sub-short-label"
                value={cycleShortLabel}
                placeholder={t(
                  "usage.dashboard.dialog.cycleShortLabelPlaceholder",
                )}
                onChange={(event) => setCycleShortLabel(event.target.value)}
              />
            </div>
          </div>
          <div className="usage-sub-grid-2">
            <div className="usage-sub-field">
              <span className="usage-sub-field-label">
                {t("usage.dashboard.dialog.billingCycle")}
              </span>
              <Select
                label={t("usage.dashboard.dialog.billingCycle")}
                value={billingCycle}
                options={cycleOptions}
                onValueChange={(value) => {
                  const next = value as SubscriptionBillingCycle;
                  setBillingCycle(next);
                  if (next === "weekly" && Number(cycleAnchorDay) > 7) {
                    setCycleAnchorDay("1");
                  }
                }}
              />
            </div>

            {billingCycle === "weekly" ? (
              <div className="usage-sub-field">
                <span className="usage-sub-field-label">
                  {t("usage.dashboard.dialog.anchorWeekday")}
                </span>
                <Select
                  label={t("usage.dashboard.dialog.anchorWeekday")}
                  value={
                    Number(cycleAnchorDay) >= 1 && Number(cycleAnchorDay) <= 7
                      ? cycleAnchorDay
                      : "1"
                  }
                  options={weekdayOptions}
                  onValueChange={setCycleAnchorDay}
                />
              </div>
            ) : billingCycle === "customHours" ? (
              <div className="usage-sub-field">
                <label
                  htmlFor="usage-sub-custom-hours"
                  className="usage-sub-field-label"
                >
                  {t("usage.dashboard.dialog.customHours")}
                </label>
                <Input
                  id="usage-sub-custom-hours"
                  type="number"
                  min="1"
                  max="8784"
                  value={customCycleHours}
                  onChange={(event) => setCustomCycleHours(event.target.value)}
                />
              </div>
            ) : billingCycle === "customDays" ? (
              <div className="usage-sub-field">
                <label
                  htmlFor="usage-sub-custom-days"
                  className="usage-sub-field-label"
                >
                  {t("usage.dashboard.dialog.customDays")}
                </label>
                <Input
                  id="usage-sub-custom-days"
                  type="number"
                  min="1"
                  max="3660"
                  value={customCycleDays}
                  onChange={(event) => setCustomCycleDays(event.target.value)}
                />
              </div>
            ) : (
              <div className="usage-sub-field">
                <label
                  htmlFor="usage-sub-anchor-day"
                  className="usage-sub-field-label"
                >
                  {t("usage.dashboard.dialog.anchorDay")}
                </label>
                <Input
                  id="usage-sub-anchor-day"
                  type="number"
                  min="1"
                  max="31"
                  value={cycleAnchorDay}
                  onChange={(event) => setCycleAnchorDay(event.target.value)}
                />
              </div>
            )}
          </div>

          {(billingCycle === "quarterly" ||
            billingCycle === "yearly" ||
            billingCycle === "customDays" ||
            billingCycle === "customHours") && (
            <div className="usage-sub-field">
              <label
                htmlFor="usage-sub-anchor-date"
                className="usage-sub-field-label"
              >
                {t("usage.dashboard.dialog.anchorDate")}
              </label>
              <Input
                id="usage-sub-anchor-date"
                type="date"
                value={cycleAnchorDate}
                onChange={(event) => setCycleAnchorDate(event.target.value)}
              />
            </div>
          )}

          <div className="usage-sub-field">
            <span className="usage-sub-field-label">
              {t("usage.dashboard.dialog.providers")}
            </span>
            <div className="usage-provider-picker">
              {providerOptions.map((item) => {
                const active = selectedProviders.includes(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    className="usage-provider-pill"
                    data-selected={active || undefined}
                    onClick={() => toggleProvider(item.id)}
                  >
                    <ProviderDot provider={item.id} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="usage-sub-switch-row">
              <Switch
                id="usage-sub-include-remote"
                checked={includeRemote}
                onCheckedChange={setIncludeRemote}
                aria-label={t("usage.dashboard.dialog.includeRemote")}
              />
              <label htmlFor="usage-sub-include-remote">
                {t("usage.dashboard.dialog.includeRemote")}
              </label>
            </div>
          </div>

          <div className="usage-sub-field">
            <label htmlFor="usage-sub-models" className="usage-sub-field-label">
              {t("usage.dashboard.dialog.modelPatterns")}
            </label>
            <Input
              id="usage-sub-models"
              value={modelPatterns}
              placeholder={t("usage.dashboard.dialog.modelPatternsPlaceholder")}
              onChange={(event) => setModelPatterns(event.target.value)}
            />
          </div>

          <fieldset className="usage-sub-fieldset">
            <legend>{t("usage.dashboard.dialog.quotasSection")}</legend>
            <div className="usage-sub-grid-2">
              <div className="usage-sub-field">
                <label
                  htmlFor="usage-sub-token-quota"
                  className="usage-sub-field-label"
                >
                  {t("usage.dashboard.dialog.tokenQuota")}
                </label>
                <Input
                  id="usage-sub-token-quota"
                  type="number"
                  min="0"
                  step="0.1"
                  value={tokenQuotaM}
                  placeholder="50"
                  onChange={(event) => setTokenQuotaM(event.target.value)}
                />
              </div>
              <div className="usage-sub-field">
                <label
                  htmlFor="usage-sub-turn-quota"
                  className="usage-sub-field-label"
                >
                  {t("usage.dashboard.dialog.turnQuota")}
                </label>
                <Input
                  id="usage-sub-turn-quota"
                  type="number"
                  min="0"
                  step="1"
                  value={turnQuota}
                  placeholder="300"
                  onChange={(event) => setTurnQuota(event.target.value)}
                />
              </div>
            </div>
          </fieldset>

          <fieldset className="usage-sub-fieldset">
            <legend>{t("usage.dashboard.dialog.manualSection")}</legend>
            <div className="usage-sub-grid-2">
              <div className="usage-sub-field">
                <label
                  htmlFor="usage-sub-manual-pct"
                  className="usage-sub-field-label"
                >
                  {t("usage.dashboard.dialog.manualPercent")}
                </label>
                <Input
                  id="usage-sub-manual-pct"
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  value={manualUsedPercent}
                  placeholder="45"
                  onChange={(event) => setManualUsedPercent(event.target.value)}
                />
              </div>
              <div className="usage-sub-field">
                <label
                  htmlFor="usage-sub-manual-tok"
                  className="usage-sub-field-label"
                >
                  {t("usage.dashboard.dialog.manualTokens")}
                </label>
                <Input
                  id="usage-sub-manual-tok"
                  type="number"
                  min="0"
                  step="0.01"
                  value={manualUsedTokensM}
                  placeholder="2.5"
                  onChange={(event) => setManualUsedTokensM(event.target.value)}
                />
              </div>
            </div>
            <div className="usage-sub-field">
              <label
                htmlFor="usage-sub-manual-note"
                className="usage-sub-field-label"
              >
                {t("usage.dashboard.dialog.manualNote")}
              </label>
              <Input
                id="usage-sub-manual-note"
                value={manualNote}
                placeholder={t("usage.dashboard.dialog.manualNotePlaceholder")}
                onChange={(event) => setManualNote(event.target.value)}
              />
            </div>
          </fieldset>

          <div className="usage-sub-switch-row">
            <Switch
              id="usage-sub-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
              aria-label={t("usage.dashboard.dialog.enabled")}
            />
            <label htmlFor="usage-sub-enabled">
              {t("usage.dashboard.dialog.enabled")}
            </label>
          </div>

          {formError && (
            <div className="usage-sub-error" role="alert">
              {formError}
            </div>
          )}

          <div className="usage-sub-dialog-footer">
            <Button onClick={() => onOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
