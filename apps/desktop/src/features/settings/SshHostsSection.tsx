import type {
  ProviderInfo,
  SshHostConfig,
  SshTestResult,
} from "@braid/protocol-ts";
import { CheckCircle2, Plus, Server, X, XCircle } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { ulid } from "ulid";
import { reportError } from "../../app/actions";
import { Button, Dialog, IconButton, Input, Switch } from "../../components/ui";
import { type MessageKey, t, useT } from "../../i18n";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { ProviderCard } from "./ProvidersSection";
import { useProviderConfigsStore } from "./provider-meta";

function newHost(): SshHostConfig {
  return {
    id: ulid(),
    name: "",
    host: "",
    port: null,
    user: null,
    identityFile: null,
    extraSshArgs: [],
    defaultRemoteRoot: null,
    agyCommand: null,
    codexCommand: null,
    opencodeCommand: null,
    piCommand: null,
    enabled: true,
  };
}

export const SSH_BUILTIN_KINDS = ["agy", "codex", "opencode", "pi"] as const;

export function sshHostAgentIds(hostId: string): readonly string[] {
  return SSH_BUILTIN_KINDS.map((kind) => `ssh:${hostId}:${kind}`);
}

export function formatSshAddress(host: SshHostConfig): string {
  return `${host.user ? `${host.user}@` : ""}${host.host}${host.port ? `:${host.port}` : ""}`;
}

/** Toggles an SSH host's enabled state, refreshes provider registry, and reloads enabled remote models. */
export async function toggleSshHostEnabled(
  host: SshHostConfig,
  enabled: boolean,
): Promise<void> {
  await useSshHostsStore.getState().save({ ...host, enabled });
  await useProvidersStore.getState().load();
  if (enabled) {
    const cfgState = useProviderConfigsStore.getState();
    const loadModels = useProvidersStore.getState().loadModels;
    const ids = sshHostAgentIds(host.id);
    await Promise.all(
      ids
        .filter((id) => cfgState.getConfig(id).enabled)
        .map((id) => loadModels(id, true).catch(() => undefined)),
    );
  }
}

const optionalFields: readonly {
  key:
    | "user"
    | "identityFile"
    | "defaultRemoteRoot"
    | "agyCommand"
    | "codexCommand"
    | "opencodeCommand"
    | "piCommand";
  labelKey: MessageKey;
  hintKey?: MessageKey;
  hint?: string;
}[] = [
  {
    key: "user",
    labelKey: "settings.ssh.user",
    hintKey: "settings.ssh.userHint",
  },
  {
    key: "identityFile",
    labelKey: "settings.ssh.identityFile",
    hintKey: "settings.ssh.identityFileHint",
  },
  {
    key: "defaultRemoteRoot",
    labelKey: "settings.ssh.defaultRemoteRoot",
    hint: "/home/dev/projects",
  },
  { key: "agyCommand", labelKey: "settings.ssh.agyCommand", hint: "agy" },
  { key: "codexCommand", labelKey: "settings.ssh.codexCommand", hint: "codex" },
  {
    key: "opencodeCommand",
    labelKey: "settings.ssh.opencodeCommand",
    hint: "opencode",
  },
  { key: "piCommand", labelKey: "settings.ssh.piCommand", hint: "pi" },
];

export function ConnectionResult({
  result,
  onDismiss,
}: {
  result: SshTestResult;
  onDismiss?: () => void;
}) {
  const tr = useT();
  const baseFacts: Array<[string, string]> = [];
  if (result.os) baseFacts.push([tr("settings.ssh.fact.os"), result.os]);
  if (result.remoteHome) {
    baseFacts.push([tr("settings.ssh.fact.home"), result.remoteHome]);
  }
  if (result.gitVersion) baseFacts.push(["Git", result.gitVersion]);

  const agentCandidates: Array<[string, string | null]> = [
    ["Antigravity", result.agyVersion],
    ["Codex", result.codexVersion],
    ["OpenCode", result.opencodeVersion ?? null],
    ["Pi", result.piVersion ?? null],
  ];
  const detectedAgents: Array<[string, string]> = agentCandidates.filter(
    (entry): entry is [string, string] => Boolean(entry[1]),
  );

  return (
    <div className="ssh-result" data-ready={result.reachable} role="status">
      <div className="ssh-result-head">
        <strong>
          {result.reachable ? (
            <CheckCircle2 size={14} aria-hidden="true" />
          ) : (
            <XCircle size={14} aria-hidden="true" />
          )}
          {result.reachable
            ? tr("settings.ssh.connected")
            : tr("settings.ssh.failed")}
        </strong>
        {onDismiss && (
          <IconButton
            className="ssh-result-dismiss"
            label={tr("settings.providers.dismissResult")}
            onClick={onDismiss}
          >
            <X size={13} aria-hidden="true" />
          </IconButton>
        )}
      </div>
      {result.reachable ? (
        <dl className="ssh-facts">
          {baseFacts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
          {detectedAgents.length > 0 ? (
            detectedAgents.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))
          ) : (
            <div key="none">
              <dt>Agents</dt>
              <dd>{tr("settings.providers.sshDetectedNone")}</dd>
            </div>
          )}
        </dl>
      ) : (
        <p>{result.error ?? tr("settings.ssh.failedDefault")}</p>
      )}
    </div>
  );
}

export function HostEditor({
  initial,
  close,
  onSaved,
}: {
  initial: SshHostConfig | null;
  close: () => void;
  onSaved?: (saved: SshHostConfig) => void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(() => initial ?? newHost());
  const [aliases, setAliases] = useState<string[]>([]);
  const [pending, setPending] = useState<"test" | "save">();
  const [result, setResult] = useState<SshTestResult>();
  const save = useSshHostsStore((state) => state.save);

  useEffect(() => {
    let active = true;
    void api
      .sshConfigAliases()
      .then((items) => {
        if (active) setAliases(items);
      })
      .catch(reportError);
    return () => {
      active = false;
    };
  }, []);

  const update = (changes: Partial<SshHostConfig>) => {
    setDraft((current) => ({ ...current, ...changes }));
    setResult(undefined);
  };
  const normalized = (): SshHostConfig => ({
    ...draft,
    host: draft.host.trim(),
    name: draft.name.trim() || draft.host.trim(),
    user: draft.user?.trim() || null,
    agyCommand: draft.agyCommand?.trim() || null,
    codexCommand: draft.codexCommand?.trim() || null,
    opencodeCommand: draft.opencodeCommand?.trim() || null,
    piCommand: draft.piCommand?.trim() || null,
  });

  const test = async () => {
    setPending("test");
    try {
      setResult(await api.sshHostTest(normalized()));
    } catch (error) {
      reportError(error);
    } finally {
      setPending(undefined);
    }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending("save");
    try {
      const payload = normalized();
      await save(payload);
      onSaved?.(payload);
      close();
    } catch (error) {
      reportError(error);
    } finally {
      setPending(undefined);
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <Dialog.Content className="ssh-dialog">
        <Dialog.Title>
          {initial ? tr("settings.ssh.editTitle") : tr("settings.ssh.addTitle")}
        </Dialog.Title>
        <Dialog.Description>{tr("settings.ssh.dialogDesc")}</Dialog.Description>
        <form className="ssh-form" onSubmit={(event) => void submit(event)}>
          {aliases.length > 0 && (
            <label className="ssh-field ssh-wide">
              {tr("settings.ssh.alias")}
              <select
                value={aliases.includes(draft.host) ? draft.host : ""}
                disabled={Boolean(pending)}
                onChange={(event) => {
                  if (event.target.value)
                    update({
                      host: event.target.value,
                      name: draft.name || event.target.value,
                    });
                }}
              >
                <option value="">{tr("settings.ssh.manualHost")}</option>
                {aliases.map((alias) => (
                  <option key={alias}>{alias}</option>
                ))}
              </select>
            </label>
          )}
          <label className="ssh-field" htmlFor="ssh-host-name">
            {tr("settings.ssh.displayName")}
            <Input
              id="ssh-host-name"
              value={draft.name}
              placeholder="dev-gpu"
              disabled={Boolean(pending)}
              onChange={(event) => update({ name: event.target.value })}
            />
          </label>
          <label className="ssh-field" htmlFor="ssh-host-address">
            {tr("settings.ssh.host")}
            <Input
              id="ssh-host-address"
              required
              value={draft.host}
              placeholder={tr("settings.ssh.hostPlaceholder")}
              autoComplete="off"
              disabled={Boolean(pending)}
              onChange={(event) => update({ host: event.target.value })}
            />
          </label>
          <label className="ssh-field" htmlFor="ssh-host-port">
            {tr("settings.ssh.port")}
            <Input
              id="ssh-host-port"
              type="number"
              min={1}
              max={65535}
              value={draft.port ?? ""}
              placeholder={tr("settings.ssh.portPlaceholder")}
              disabled={Boolean(pending)}
              onChange={(event) =>
                update({ port: event.target.valueAsNumber || null })
              }
            />
          </label>
          {optionalFields.map(({ key, labelKey, hintKey, hint }) => (
            <label className="ssh-field" key={key} htmlFor={`ssh-host-${key}`}>
              {tr(labelKey)}
              <Input
                id={`ssh-host-${key}`}
                value={draft[key] ?? ""}
                placeholder={hintKey ? tr(hintKey) : hint}
                disabled={Boolean(pending)}
                autoComplete="off"
                onChange={(event) =>
                  update({ [key]: event.target.value || null })
                }
              />
            </label>
          ))}
          {result && (
            <div className="ssh-wide">
              <ConnectionResult result={result} />
            </div>
          )}
          <div className="ssh-dialog-actions ssh-wide">
            <Button
              type="button"
              disabled={!draft.host.trim() || Boolean(pending)}
              onClick={() => void test()}
            >
              {pending === "test"
                ? tr("settings.ssh.testing")
                : tr("settings.ssh.testConnection")}
            </Button>
            <div>
              <Dialog.Close asChild>
                <Button type="button" disabled={Boolean(pending)}>
                  {tr("common.cancel")}
                </Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant="primary"
                disabled={!draft.host.trim() || Boolean(pending)}
              >
                {pending === "save"
                  ? tr("settings.ssh.savingHost")
                  : tr("settings.ssh.saveHost")}
              </Button>
            </div>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

export function fallbackRemoteProvider(
  host: SshHostConfig,
  kind: "agy" | "codex" | "opencode" | "pi",
): ProviderInfo {
  const label =
    kind === "agy"
      ? "Antigravity"
      : kind === "opencode"
        ? "OpenCode"
        : kind === "pi"
          ? "Pi"
          : "Codex";
  const command =
    kind === "agy"
      ? host.agyCommand
      : kind === "opencode"
        ? host.opencodeCommand
        : kind === "pi"
          ? host.piCommand
          : host.codexCommand;
  return {
    id: `ssh:${host.id}:${kind}`,
    displayName: `${label} · ${host.name}`,
    status: host.enabled ? "checking" : "notInstalled",
    version: null,
    executable: command ?? kind,
    capabilities: {
      loadSession: false,
      setModel: false,
      setMode: false,
      images: false,
      slashCommands: false,
      plan: false,
      usage: false,
    },
    statusDetail: host.enabled ? null : t("status.provider.disabled"),
  };
}

interface ProbeControls {
  onProbe: (id: string) => Promise<void>;
  probingIds: Readonly<Record<string, boolean>>;
}

/** Compact single-line SSH host control strip shown inside an SSH environment tab. */
export function SshHostBar({
  host,
  edit,
  onProbe,
  onDeleted,
}: {
  host: SshHostConfig;
  edit: () => void;
  onProbe: (id: string) => Promise<void>;
  onDeleted?: (hostId: string) => void;
}) {
  const tr = useT();
  const updatingProviders = useProvidersStore(
    (state) => state.updatingProviders,
  );
  const remove = useSshHostsStore((state) => state.remove);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SshTestResult>();
  const [confirming, setConfirming] = useState(false);

  const agentIds = useMemo(() => sshHostAgentIds(host.id), [host.id]);
  const updatingAgent = agentIds.some((id) => updatingProviders[id]);

  useEffect(() => {
    void host.id;
    setResult(undefined);
    setConfirming(false);
  }, [host.id]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="ssh-host-bar-wrap"
      data-host-enabled={host.enabled}
      aria-label={tr("settings.ssh.hostCardAria", { name: host.name })}
    >
      <div className="ssh-host-bar">
        <div className="ssh-host-bar-identity">
          <Server size={15} aria-hidden="true" className="ssh-host-bar-icon" />
          <strong className="ssh-host-bar-name">{host.name}</strong>
          <span className="ssh-address">{formatSshAddress(host)}</span>
          {!host.enabled && (
            <span className="provider-status-badge" data-status="disabled">
              {tr("status.provider.hostDisabled")}
            </span>
          )}
        </div>
        <div className="ssh-host-bar-actions">
          <label
            className="provider-enable-control"
            htmlFor={`ssh-enabled-${host.id}`}
          >
            <span>{tr("common.enable")}</span>
            <Switch
              id={`ssh-enabled-${host.id}`}
              aria-label={tr("settings.ssh.enableHostAria", {
                name: host.name,
              })}
              checked={host.enabled}
              disabled={busy || updatingAgent}
              onCheckedChange={(enabled) =>
                void run(() => toggleSshHostEnabled(host, enabled))
              }
            />
          </label>
          <Button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                setResult(await api.sshHostTest(host));
                if (host.enabled) {
                  const cfgState = useProviderConfigsStore.getState();
                  await Promise.all(
                    agentIds
                      .filter((id) => cfgState.getConfig(id).enabled)
                      .map(onProbe),
                  );
                }
              })
            }
          >
            {tr("settings.ssh.testConnection")}
          </Button>
          <Button type="button" disabled={busy || updatingAgent} onClick={edit}>
            {tr("common.edit")}
          </Button>
          <Button
            type="button"
            disabled={busy || updatingAgent}
            onClick={() => setConfirming(true)}
          >
            {tr("common.delete")}
          </Button>
        </div>
      </div>

      {result && (
        <ConnectionResult
          result={result}
          onDismiss={() => setResult(undefined)}
        />
      )}

      <Dialog.Root
        open={confirming}
        onOpenChange={(open) => {
          if (!busy) setConfirming(open);
        }}
      >
        <Dialog.Content className="ssh-dialog">
          <Dialog.Title>
            {tr("settings.ssh.removeTitle", { name: host.name })}
          </Dialog.Title>
          <Dialog.Description>
            {tr("settings.ssh.removeDesc")}
          </Dialog.Description>
          <div className="ssh-dialog-actions">
            <Dialog.Close asChild>
              <Button disabled={busy}>{tr("common.cancel")}</Button>
            </Dialog.Close>
            <Button
              variant="primary"
              disabled={busy || updatingAgent}
              onClick={() =>
                void run(async () => {
                  await remove(host.id);
                  setConfirming(false);
                  onDeleted?.(host.id);
                })
              }
            >
              {tr("settings.ssh.removeConfirm")}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </section>
  );
}

function HostCard({
  host,
  edit,
  onProbe,
  probingIds,
}: ProbeControls & {
  host: SshHostConfig;
  edit: () => void;
}) {
  const providers = useProvidersStore((state) => state.providers);
  const modelsByProvider = useProvidersStore((state) => state.modelsByProvider);
  const loadingModels = useProvidersStore((state) => state.loadingModels);
  const modelsFailed = useProvidersStore((state) => state.modelsFailed);
  const loadModels = useProvidersStore((state) => state.loadModels);
  const configs = useProviderConfigsStore((state) => state.configs);
  const loadedConfigs = useProviderConfigsStore((state) => state.loaded);
  const agentIds = useMemo(() => sshHostAgentIds(host.id), [host.id]);

  useEffect(() => {
    const missing = agentIds.filter((id) => !loadedConfigs[id]);
    if (missing.length > 0) {
      void useProviderConfigsStore.getState().loadConfigs(missing);
    }
  }, [agentIds, loadedConfigs]);

  useEffect(() => {
    if (!host.enabled) return;
    for (const id of agentIds) {
      const hasRegistered = providers.some((provider) => provider.id === id);
      if (
        !hasRegistered ||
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
    agentIds,
    configs,
    host.enabled,
    loadModels,
    loadedConfigs,
    loadingModels,
    modelsByProvider,
    modelsFailed,
    providers,
  ]);

  return (
    <div className="provider-card ssh-host-card">
      <SshHostBar host={host} edit={edit} onProbe={onProbe} />
      <div className="ssh-agent-cards">
        {SSH_BUILTIN_KINDS.map((kind) => {
          const providerId = `ssh:${host.id}:${kind}`;
          const provider =
            providers.find(({ id }) => id === providerId) ??
            fallbackRemoteProvider(host, kind);
          return (
            <ProviderCard
              key={providerId}
              provider={provider}
              models={modelsByProvider[providerId] ?? null}
              modelsLoading={Boolean(loadingModels[providerId])}
              modelsFailed={Boolean(modelsFailed[providerId])}
              probing={Boolean(probingIds[providerId])}
              onProbe={onProbe}
              onLoadModels={loadModels}
              hostEnabled={host.enabled}
              sshHost={host}
              nested
            />
          );
        })}
      </div>
    </div>
  );
}

export function SshHostsSection({ onProbe, probingIds }: ProbeControls) {
  const tr = useT();
  const hosts = useSshHostsStore((state) => state.hosts);
  const [editing, setEditing] = useState<SshHostConfig | null>();
  return (
    <section className="ssh-hosts-section" aria-labelledby="ssh-hosts-heading">
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="ssh-hosts-heading">{tr("settings.ssh.heading")}</h2>
          <p>{tr("settings.ssh.subtitle")}</p>
        </div>
        <Button onClick={() => setEditing(null)}>
          <Plus size={14} aria-hidden="true" /> {tr("settings.ssh.add")}
        </Button>
      </header>
      <div className="provider-card-list">
        {hosts.length === 0 && (
          <p className="settings-row-desc">{tr("settings.ssh.empty")}</p>
        )}
        {hosts.map((host) => (
          <HostCard
            key={host.id}
            host={host}
            edit={() => setEditing(host)}
            onProbe={onProbe}
            probingIds={probingIds}
          />
        ))}
      </div>
      {editing !== undefined && (
        <HostEditor initial={editing} close={() => setEditing(undefined)} />
      )}
    </section>
  );
}
