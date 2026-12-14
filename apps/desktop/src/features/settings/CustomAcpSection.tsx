import type {
  CustomAcpProviderConfig,
  ProviderProcessMode,
} from "@braid/protocol-ts";
import { Monitor, Pencil, Plus, Server, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Chip,
  Dialog,
  IconButton,
  Input,
  ProviderDot,
  Switch,
  Textarea,
  toast,
} from "../../components/ui";
import { type MessageKey, t, useT } from "../../i18n";
import { useCustomAcpStore } from "../../stores/custom-acp";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { ProviderCard } from "./ProvidersSection";
import {
  customAcpProviderId,
  isValidRemoteCommand,
  providerStatusLabels,
  useProviderConfigsStore,
} from "./provider-meta";
import "./acp-presets.css";

const slugPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;

interface AcpPresetTemplate {
  key: "kimi" | "minimax" | "zcode";
  nameKey: MessageKey;
  descKey: MessageKey;
  /** Provider ID used by the brand dot token. */
  dot: string;
  slug: string;
  command: string;
  args: string[];
}

/**
 * One-click templates for the "Add custom ACP agent" dialog.
 *
 * Templates only prefill the local form fields, so they work identically for
 * local agents and agents bound to an SSH host (the SSH host selector is left
 * untouched).
 */
const acpPresetTemplates: readonly AcpPresetTemplate[] = [
  {
    key: "kimi",
    nameKey: "settings.customAcp.presets.kimi",
    descKey: "settings.customAcp.presets.kimiDesc",
    dot: "kimi",
    slug: "kimi",
    command: "kimi",
    args: ["acp"],
  },
  {
    key: "minimax",
    nameKey: "settings.customAcp.presets.minimax",
    descKey: "settings.customAcp.presets.minimaxDesc",
    dot: "minimax",
    slug: "minimax",
    command: "mcode",
    args: ["acp"],
  },
  {
    key: "zcode",
    nameKey: "settings.customAcp.presets.zcode",
    descKey: "settings.customAcp.presets.zcodeDesc",
    dot: "acp:zcode",
    slug: "zcode",
    command: "zcode-acp",
    args: [],
  },
];

type OpenDialog =
  | { kind: "add" }
  | { kind: "edit" | "delete"; config: CustomAcpProviderConfig };

function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 40);
}

function errorText(error: unknown): string {
  return error && typeof error === "object" && "message" in error
    ? String(error.message)
    : t("common.operationFailedRetry");
}

export function CustomAcpDialog({
  config,
  defaultSshHostId,
  onClose,
  onSaved,
}: {
  config?: CustomAcpProviderConfig;
  defaultSshHostId?: string;
  onClose: () => void;
  onSaved?: (saved: CustomAcpProviderConfig) => void;
}) {
  const tr = useT();
  const save = useCustomAcpStore((state) => state.save);
  const sshHosts = useSshHostsStore((state) => state.hosts);
  const [name, setName] = useState(config?.displayName ?? "");
  const [slug, setSlug] = useState(config?.id ?? "");
  const [manualSlug, setManualSlug] = useState(Boolean(config));
  const [sshHostId, setSshHostId] = useState(
    config?.sshHostId ?? defaultSshHostId ?? "",
  );
  const [command, setCommand] = useState(config?.command ?? "");
  const [args, setArgs] = useState(config?.args.join("\n") ?? "");
  const [env, setEnv] = useState(() =>
    (config?.env ?? []).map((entry, index) => ({
      ...entry,
      row: index,
    })),
  );
  const [nextEnvRow, setNextEnvRow] = useState(env.length);
  const [processMode, setProcessMode] = useState<ProviderProcessMode>(
    config?.processMode ?? "shared",
  );
  const [enabled, setEnabled] = useState(config?.enabled ?? true);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const id = slug.trim();
  const isRemote = sshHostId.trim().length > 0;
  const hostMissing =
    isRemote && !sshHosts.some((host) => host.id === sshHostId);
  const previewId = customAcpProviderId(id || "<slug>", sshHostId || null);
  const nameInvalid = !name.trim() || [...name.trim()].length > 60;
  const slugInvalid = !slugPattern.test(id);
  const commandBlankOrMultiline = !command.trim() || /[\r\n\0]/.test(command);
  const remoteCommandInvalid =
    isRemote && !commandBlankOrMultiline && !isValidRemoteCommand(command);
  const commandInvalid = commandBlankOrMultiline || remoteCommandInvalid;
  const argsInvalid = args.includes("\0");
  const envInvalid = env.some(
    ({ key, value }) => /[=\r\n\0]/.test(key) || value.includes("\0"),
  );

  function applyPreset(preset: AcpPresetTemplate) {
    setName(tr(preset.nameKey));
    setSlug(preset.slug);
    setManualSlug(true);
    setCommand(preset.command);
    setArgs(preset.args.join("\n"));
    setSubmitted(false);
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitted(true);
    setError("");
    if (
      saving ||
      nameInvalid ||
      slugInvalid ||
      commandInvalid ||
      argsInvalid ||
      envInvalid
    )
      return;
    setSaving(true);
    try {
      const payload: CustomAcpProviderConfig = {
        id,
        displayName: name.trim(),
        command: command.trim(),
        args: args.split(/\r?\n/).filter((arg) => arg.trim()),
        env: env
          .filter(({ key }) => key.trim())
          .map(({ key, value }) => ({ key: key.trim(), value })),
        processMode,
        enabled,
        ...(isRemote ? { sshHostId: sshHostId.trim() } : {}),
      };
      const saved = await save(payload);
      const registeredId = customAcpProviderId(saved.id, saved.sshHostId);
      const provider = useProvidersStore
        .getState()
        .providers.find((item) => item.id === registeredId);
      const status = saved.enabled
        ? provider && providerStatusLabels[provider.status]
        : tr("status.provider.disabled");
      toast(
        status
          ? tr("settings.customAcp.savedWithStatusToast", {
              name: saved.displayName,
              status,
            })
          : tr("settings.customAcp.savedToast", { name: saved.displayName }),
      );
      onSaved?.(saved);
      onClose();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <Dialog.Content className="custom-acp-dialog">
        <Dialog.Title>
          {config
            ? tr("settings.customAcp.editTitle")
            : tr("settings.customAcp.addTitle")}
        </Dialog.Title>
        <Dialog.Description>
          {tr("settings.customAcp.dialogDesc")}
        </Dialog.Description>
        <form onSubmit={(event) => void submit(event)}>
          {!config && (
            <fieldset
              className="custom-acp-presets"
              aria-label={tr("settings.customAcp.presets.label")}
            >
              <legend className="custom-acp-presets-label">
                {tr("settings.customAcp.presets.label")}
              </legend>
              {acpPresetTemplates.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="custom-acp-preset"
                  data-preset={preset.key}
                  title={tr(preset.descKey)}
                  aria-label={tr("settings.customAcp.presets.apply", {
                    name: tr(preset.nameKey),
                  })}
                  disabled={saving}
                  onClick={() => applyPreset(preset)}
                >
                  <ProviderDot provider={preset.dot} />
                  <span>{tr(preset.nameKey)}</span>
                  <code>{preset.command}</code>
                </button>
              ))}
              <span className="custom-acp-presets-hint">
                {tr("settings.customAcp.presets.hint")}
              </span>
            </fieldset>
          )}
          <fieldset className="custom-acp-form" disabled={saving}>
            <label className="provider-field" htmlFor="custom-acp-name">
              <span>{tr("settings.customAcp.displayName")}</span>
              <Input
                id="custom-acp-name"
                value={name}
                placeholder={tr("settings.customAcp.displayNamePlaceholder")}
                onChange={(event) => {
                  setName(event.target.value);
                  if (!manualSlug) setSlug(slugFromName(event.target.value));
                }}
                aria-invalid={submitted && nameInvalid}
                aria-describedby={
                  submitted && nameInvalid ? "custom-acp-name-error" : undefined
                }
              />
              {submitted && nameInvalid && (
                <span
                  className="provider-field-error"
                  id="custom-acp-name-error"
                  role="alert"
                >
                  {tr("settings.customAcp.displayNameError")}
                </span>
              )}
            </label>
            <label className="provider-field" htmlFor="custom-acp-slug">
              <span>{tr("settings.customAcp.slug")}</span>
              <Input
                id="custom-acp-slug"
                value={slug}
                placeholder="antigravity-acp"
                readOnly={Boolean(config)}
                spellCheck={false}
                onChange={(event) => {
                  setManualSlug(true);
                  setSlug(event.target.value);
                }}
                aria-invalid={submitted && slugInvalid}
                aria-describedby={
                  submitted && slugInvalid
                    ? "custom-acp-slug-error"
                    : "custom-acp-id"
                }
              />
              {submitted && slugInvalid && (
                <span
                  className="provider-field-error"
                  id="custom-acp-slug-error"
                  role="alert"
                >
                  {tr("settings.customAcp.slugError")}
                </span>
              )}
            </label>
            <label
              className="ssh-field custom-acp-wide"
              htmlFor="custom-acp-host"
            >
              <span>{tr("settings.customAcp.targetHost")}</span>
              <select
                id="custom-acp-host"
                value={sshHostId}
                onChange={(event) => setSshHostId(event.target.value)}
              >
                <option value="">{tr("settings.customAcp.hostLocal")}</option>
                {hostMissing && (
                  <option value={sshHostId}>
                    {tr("settings.customAcp.hostMissingOption", {
                      id: sshHostId,
                    })}
                  </option>
                )}
                {sshHosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {tr("settings.customAcp.hostRemoteOption", {
                      name: host.name,
                      host: host.host,
                    })}
                  </option>
                ))}
              </select>
            </label>
            <div className="custom-acp-id custom-acp-wide" id="custom-acp-id">
              {tr("settings.customAcp.registeredId")} <code>{previewId}</code>
            </div>
            <label
              className="provider-field custom-acp-wide"
              htmlFor="custom-acp-command"
            >
              <span>{tr("settings.customAcp.command")}</span>
              <Input
                id="custom-acp-command"
                value={command}
                placeholder={
                  isRemote
                    ? tr("settings.customAcp.remoteCommandPlaceholder")
                    : tr("settings.customAcp.commandPlaceholder")
                }
                spellCheck={false}
                onChange={(event) => setCommand(event.target.value)}
                aria-invalid={submitted && commandInvalid}
                aria-describedby={
                  submitted && commandInvalid
                    ? "custom-acp-command-error"
                    : undefined
                }
              />
              {submitted && commandInvalid && (
                <span
                  className="provider-field-error"
                  id="custom-acp-command-error"
                  role="alert"
                >
                  {remoteCommandInvalid
                    ? tr("settings.customAcp.remoteCommandError")
                    : tr("settings.customAcp.commandError")}
                </span>
              )}
            </label>
            <label
              className="provider-field custom-acp-wide"
              htmlFor="custom-acp-args"
            >
              <span>{tr("settings.customAcp.args")}</span>
              <Textarea
                id="custom-acp-args"
                value={args}
                rows={3}
                spellCheck={false}
                placeholder={tr("settings.customAcp.argsPlaceholder")}
                onChange={(event) => setArgs(event.target.value)}
              />
              {submitted && argsInvalid && (
                <span className="provider-field-error" role="alert">
                  {tr("settings.customAcp.argsError")}
                </span>
              )}
            </label>
            <fieldset className="custom-acp-env custom-acp-wide">
              <legend>{tr("settings.providers.envVars")}</legend>
              <div className="provider-env-header">
                <span className="provider-config-note">
                  {tr("settings.customAcp.envNoCreds")}
                </span>
                <Button
                  onClick={() => {
                    setEnv([...env, { row: nextEnvRow, key: "", value: "" }]);
                    setNextEnvRow(nextEnvRow + 1);
                  }}
                >
                  <Plus size={13} aria-hidden="true" />{" "}
                  {tr("settings.providers.addEnvVar")}
                </Button>
              </div>
              <div className="provider-env-list">
                {env.map((entry, index) => (
                  <div className="provider-env-row" key={entry.row}>
                    <Input
                      aria-label={tr("settings.customAcp.envKeyIndex", {
                        index: index + 1,
                      })}
                      placeholder="LANG"
                      value={entry.key}
                      spellCheck={false}
                      onChange={(event) =>
                        setEnv(
                          env.map((item) =>
                            item.row === entry.row
                              ? { ...item, key: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                    <Input
                      aria-label={tr("settings.customAcp.envValueIndex", {
                        index: index + 1,
                      })}
                      autoComplete="off"
                      value={entry.value}
                      spellCheck={false}
                      onChange={(event) =>
                        setEnv(
                          env.map((item) =>
                            item.row === entry.row
                              ? { ...item, value: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                    <IconButton
                      label={tr("settings.customAcp.removeEnvIndex", {
                        index: index + 1,
                      })}
                      onClick={() =>
                        setEnv(env.filter((item) => item.row !== entry.row))
                      }
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                ))}
              </div>
              {submitted && envInvalid && (
                <span className="provider-field-error" role="alert">
                  {tr("settings.customAcp.envError")}
                </span>
              )}
            </fieldset>
            <label className="ssh-field">
              <span>{tr("settings.providers.processMode")}</span>
              <select
                value={processMode}
                onChange={(event) =>
                  setProcessMode(
                    event.target.value === "perTask" ? "perTask" : "shared",
                  )
                }
              >
                <option value="shared">
                  {tr("settings.providers.processModeShared")}
                </option>
                <option value="perTask">
                  {tr("settings.providers.processModePerTask")}
                </option>
              </select>
            </label>
            <label
              className="provider-enable-control custom-acp-enabled"
              htmlFor="custom-acp-enabled"
            >
              <span>{tr("settings.customAcp.enableAgent")}</span>
              <Switch
                id="custom-acp-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
              />
            </label>
          </fieldset>
          {error && (
            <div className="provider-field-error" role="alert">
              {error}
            </div>
          )}
          <div className="dialog-actions">
            <Button disabled={saving} onClick={onClose}>
              {tr("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving
                ? tr("settings.customAcp.savingAndProbing")
                : tr("common.save")}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

export function DeleteCustomAcpDialog({
  config,
  onClose,
  onDeleted,
}: {
  config: CustomAcpProviderConfig;
  onClose: () => void;
  onDeleted?: (deleted: CustomAcpProviderConfig) => void;
}) {
  const tr = useT();
  const remove = useCustomAcpStore((state) => state.remove);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function confirm() {
    setDeleting(true);
    setError("");
    try {
      await remove(config.id);
      toast(
        tr("settings.customAcp.deletedToast", { name: config.displayName }),
      );
      onDeleted?.(config);
      onClose();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !deleting) onClose();
      }}
    >
      <Dialog.Content>
        <Dialog.Title>{tr("settings.customAcp.deleteTitle")}</Dialog.Title>
        <Dialog.Description>
          {tr("settings.customAcp.deleteDesc", {
            name: config.displayName,
            id: customAcpProviderId(config.id, config.sshHostId),
          })}
        </Dialog.Description>
        {error && (
          <div className="provider-field-error" role="alert">
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <Button disabled={deleting} onClick={onClose}>
            {tr("common.cancel")}
          </Button>
          <Button
            variant="danger"
            disabled={deleting}
            onClick={() => void confirm()}
          >
            {deleting ? tr("common.deleting") : tr("common.confirmDelete")}
          </Button>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

/** Manages user-defined ACP agents alongside the built-in Providers. */
export function CustomAcpSection({
  onProbe,
  probingIds,
}: {
  onProbe: (id: string) => Promise<void>;
  probingIds: Record<string, boolean>;
}) {
  const tr = useT();
  const items = useCustomAcpStore((state) => state.items);
  const loading = useCustomAcpStore((state) => state.loading);
  const load = useCustomAcpStore((state) => state.load);
  const sshHosts = useSshHostsStore((state) => state.hosts);
  const loadSshHosts = useSshHostsStore((state) => state.load);
  const providers = useProvidersStore((state) => state.providers);
  const modelsByProvider = useProvidersStore((state) => state.modelsByProvider);
  const loadingModels = useProvidersStore((state) => state.loadingModels);
  const modelsFailed = useProvidersStore((state) => state.modelsFailed);
  const loadModels = useProvidersStore((state) => state.loadModels);
  const configs = useProviderConfigsStore((state) => state.configs);
  const loadedConfigs = useProviderConfigsStore((state) => state.loaded);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);

  useEffect(() => {
    void load().catch(reportError);
    if (useSshHostsStore.getState().hosts.length === 0) {
      void loadSshHosts().catch(reportError);
    }
  }, [load, loadSshHosts]);

  useEffect(() => {
    for (const item of items) {
      if (!item.sshHostId) continue;
      const host = sshHosts.find(
        (candidate) => candidate.id === item.sshHostId,
      );
      if (!host?.enabled) continue;
      const id = customAcpProviderId(item.id, item.sshHostId);
      const provider = providers.find((candidate) => candidate.id === id);
      if (
        provider?.status !== "ready" ||
        !loadedConfigs[id] ||
        !configs[id]?.enabled ||
        modelsByProvider[id] !== undefined ||
        loadingModels[id] ||
        modelsFailed[id]
      ) {
        continue;
      }
      void loadModels(id).catch(() => undefined);
    }
  }, [
    configs,
    items,
    loadModels,
    loadedConfigs,
    loadingModels,
    modelsByProvider,
    modelsFailed,
    providers,
    sshHosts,
  ]);

  return (
    <section
      className="custom-acp-section"
      aria-labelledby="custom-acp-heading"
    >
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="custom-acp-heading">{tr("settings.customAcp.heading")}</h2>
          <p>
            {tr("settings.customAcp.subtitleBefore")}
            <code>agy acp</code>
            {tr("settings.customAcp.subtitleMiddle")}
            <code>claude-code-acp</code>
            {tr("settings.customAcp.subtitleAfter")}
          </p>
        </div>
        <Button onClick={() => setDialog({ kind: "add" })}>
          <Plus size={14} aria-hidden="true" />
          {tr("settings.customAcp.add")}
        </Button>
      </header>
      {items.length === 0 && (
        <p className="custom-acp-empty">
          {loading
            ? tr("settings.customAcp.loading")
            : tr("settings.customAcp.empty")}
        </p>
      )}
      {items.length > 0 && (
        <div className="provider-card-list">
          {items.map((item) => {
            const id = customAcpProviderId(item.id, item.sshHostId);
            const sshHost = item.sshHostId
              ? sshHosts.find((candidate) => candidate.id === item.sshHostId)
              : undefined;
            const provider = providers.find((candidate) => candidate.id === id);
            const config = configs[id];
            const definition = config
              ? {
                  ...item,
                  enabled: config.enabled,
                  processMode: config.processMode,
                }
              : item;
            const locationBadge = item.sshHostId ? (
              <Chip
                className="custom-acp-host-badge"
                data-remote="true"
                title={
                  sshHost ? `${sshHost.name} (${sshHost.host})` : item.sshHostId
                }
              >
                <Server size={11} aria-hidden="true" />
                {sshHost
                  ? tr("settings.customAcp.hostRemoteBadge", {
                      name: sshHost.name,
                    })
                  : tr("settings.customAcp.hostMissingOption", {
                      id: item.sshHostId,
                    })}
              </Chip>
            ) : (
              <Chip className="custom-acp-host-badge" data-remote="false">
                <Monitor size={11} aria-hidden="true" />
                {tr("settings.customAcp.hostLocalBadge")}
              </Chip>
            );
            const actions = (
              <>
                <Button
                  onClick={() =>
                    setDialog({ kind: "edit", config: definition })
                  }
                  aria-label={tr("settings.customAcp.editAria", {
                    name: item.displayName,
                  })}
                >
                  <Pencil size={13} aria-hidden="true" /> {tr("common.edit")}
                </Button>
                <IconButton
                  onClick={() =>
                    setDialog({ kind: "delete", config: definition })
                  }
                  label={tr("settings.customAcp.deleteAria", {
                    name: item.displayName,
                  })}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </IconButton>
              </>
            );
            if (!provider && item.sshHostId && !sshHost) {
              return (
                <article
                  key={id}
                  className="provider-card"
                  data-provider-id={id}
                  data-status="disabled"
                  aria-label={tr("settings.providers.cardAria", {
                    name: item.displayName,
                  })}
                >
                  <div className="provider-card-header">
                    <div className="provider-card-identity">
                      <ProviderDot provider={id} muted />
                      <strong className="provider-card-name">
                        {item.displayName}
                      </strong>
                      <Chip className="provider-id-chip" title={id}>
                        {id}
                      </Chip>
                      {locationBadge}
                    </div>
                    <div className="provider-card-actions">{actions}</div>
                  </div>
                  <div className="provider-status-hint" data-status="disabled">
                    <span>
                      {tr("settings.customAcp.hostMissingHint", {
                        id: item.sshHostId,
                      })}
                    </span>
                  </div>
                </article>
              );
            }
            if (!provider)
              return (
                <p className="custom-acp-empty" key={id}>
                  {tr("settings.customAcp.fetchingStatus", {
                    name: item.displayName,
                  })}
                </p>
              );
            return (
              <ProviderCard
                key={id}
                provider={provider}
                models={modelsByProvider[id] ?? null}
                modelsLoading={Boolean(loadingModels[id])}
                modelsFailed={Boolean(modelsFailed[id])}
                probing={Boolean(probingIds[id])}
                onProbe={onProbe}
                onLoadModels={loadModels}
                hostEnabled={sshHost ? sshHost.enabled : true}
                sshHost={sshHost}
                customAcp={{
                  command: [item.command, ...item.args]
                    .map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
                    .join(" "),
                  locationBadge,
                  actions,
                }}
              />
            );
          })}
        </div>
      )}
      {dialog?.kind === "add" && (
        <CustomAcpDialog onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === "edit" && (
        <CustomAcpDialog
          config={dialog.config}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "delete" && (
        <DeleteCustomAcpDialog
          config={dialog.config}
          onClose={() => setDialog(null)}
        />
      )}
    </section>
  );
}
