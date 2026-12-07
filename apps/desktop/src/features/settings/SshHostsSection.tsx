import type {
  ModelInfo,
  ProviderInfo,
  SshHostConfig,
  SshTestResult,
} from "@braid/protocol-ts";
import { CheckCircle2, Plus, Server, XCircle } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { ulid } from "ulid";
import { reportError } from "../../app/actions";
import { Button, Dialog, Input, Switch, toast } from "../../components/ui";
import { api } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSshHostsStore } from "../../stores/ssh-hosts";
import { ProviderCard } from "./ProvidersSection";
import { providerStatusLabels, useProviderConfigsStore } from "./provider-meta";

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
    enabled: true,
  };
}

const optionalFields = [
  { key: "user", label: "用户名", hint: "使用 SSH 配置中的用户" },
  {
    key: "identityFile",
    label: "本机私钥文件路径",
    hint: "使用 OpenSSH 默认认证",
  },
  {
    key: "defaultRemoteRoot",
    label: "默认远端目录",
    hint: "/home/dev/projects",
  },
  { key: "agyCommand", label: "远端 agy 命令", hint: "agy" },
  { key: "codexCommand", label: "远端 codex 命令", hint: "codex" },
] as const;

function ConnectionResult({ result }: { result: SshTestResult }) {
  return (
    <div className="ssh-result" data-ready={result.reachable} role="status">
      <strong>
        {result.reachable ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
        {result.reachable ? "SSH 连接成功" : "SSH 连接失败"}
      </strong>
      {result.reachable ? (
        <dl className="ssh-facts">
          {[
            ["系统", result.os],
            ["主目录", result.remoteHome],
            ["Git", result.gitVersion],
            ["Antigravity", result.agyVersion],
            ["Codex", result.codexVersion],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value ?? "未检测到"}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p>{result.error ?? "请检查主机配置后重试。"}</p>
      )}
    </div>
  );
}

function HostEditor({
  initial,
  close,
}: {
  initial: SshHostConfig | null;
  close: () => void;
}) {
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
  const normalized = () => ({
    ...draft,
    host: draft.host.trim(),
    name: draft.name.trim() || draft.host.trim(),
    user: draft.user?.trim() || null,
    agyCommand: draft.agyCommand?.trim() || null,
    codexCommand: draft.codexCommand?.trim() || null,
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
      await save(normalized());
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
          {initial ? "编辑 SSH 主机" : "添加 SSH 主机"}
        </Dialog.Title>
        <Dialog.Description>
          使用本机 OpenSSH 的 Host 别名或填写连接地址。Agent
          命令可指定远端绝对路径。
        </Dialog.Description>
        <form className="ssh-form" onSubmit={(event) => void submit(event)}>
          {aliases.length > 0 && (
            <label className="ssh-field ssh-wide">
              OpenSSH Host 别名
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
                <option value="">手动填写主机</option>
                {aliases.map((alias) => (
                  <option key={alias}>{alias}</option>
                ))}
              </select>
            </label>
          )}
          <label className="ssh-field" htmlFor="ssh-host-name">
            展示名称
            <Input
              id="ssh-host-name"
              value={draft.name}
              placeholder="dev-gpu"
              disabled={Boolean(pending)}
              onChange={(event) => update({ name: event.target.value })}
            />
          </label>
          <label className="ssh-field" htmlFor="ssh-host-address">
            SSH 主机
            <Input
              id="ssh-host-address"
              required
              value={draft.host}
              placeholder="Host 别名或主机名"
              autoComplete="off"
              disabled={Boolean(pending)}
              onChange={(event) => update({ host: event.target.value })}
            />
          </label>
          <label className="ssh-field" htmlFor="ssh-host-port">
            端口
            <Input
              id="ssh-host-port"
              type="number"
              min={1}
              max={65535}
              value={draft.port ?? ""}
              placeholder="使用 OpenSSH 配置"
              disabled={Boolean(pending)}
              onChange={(event) =>
                update({ port: event.target.valueAsNumber || null })
              }
            />
          </label>
          {optionalFields.map(({ key, label, hint }) => (
            <label className="ssh-field" key={key} htmlFor={`ssh-host-${key}`}>
              {label}
              <Input
                id={`ssh-host-${key}`}
                value={draft[key] ?? ""}
                placeholder={hint}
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
              {pending === "test" ? "正在连接…" : "测试连接"}
            </Button>
            <div>
              <Dialog.Close asChild>
                <Button type="button" disabled={Boolean(pending)}>
                  取消
                </Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant="primary"
                disabled={!draft.host.trim() || Boolean(pending)}
              >
                {pending === "save" ? "正在保存…" : "保存主机"}
              </Button>
            </div>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function fallbackRemoteProvider(
  host: SshHostConfig,
  kind: "agy" | "codex",
): ProviderInfo {
  return {
    id: `ssh:${host.id}:${kind}`,
    displayName: `${kind === "agy" ? "Antigravity" : "Codex"} · ${host.name}`,
    status: host.enabled ? "checking" : "notInstalled",
    version: null,
    executable: (kind === "agy" ? host.agyCommand : host.codexCommand) ?? kind,
    capabilities: {
      loadSession: false,
      setModel: false,
      setMode: false,
      images: false,
      slashCommands: false,
      plan: false,
      usage: false,
    },
    statusDetail: host.enabled ? null : "已停用",
  };
}

function HostCard({ host, edit }: { host: SshHostConfig; edit: () => void }) {
  const providers = useProvidersStore((state) => state.providers);
  const probeProvider = useProvidersStore((state) => state.probe);
  const configs = useProviderConfigsStore((state) => state.configs);
  const loadedConfigs = useProviderConfigsStore((state) => state.loaded);
  const { save, remove } = useSshHostsStore.getState();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SshTestResult>();
  const [confirming, setConfirming] = useState(false);
  const [modelsByProvider, setModelsByProvider] = useState<
    Record<string, ModelInfo[] | null>
  >({});
  const [loadingModels, setLoadingModels] = useState<Record<string, boolean>>(
    {},
  );
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({});

  const agentIds = useMemo(
    () => [`ssh:${host.id}:agy`, `ssh:${host.id}:codex`] as const,
    [host.id],
  );

  const fetchModels = useCallback(
    async (providerId: string, refresh = false) => {
      setLoadingModels((prev) => ({ ...prev, [providerId]: true }));
      try {
        const models = await api.providerModels(providerId, refresh);
        setModelsByProvider((prev) => ({ ...prev, [providerId]: models }));
      } catch {
        setModelsByProvider((prev) => ({ ...prev, [providerId]: [] }));
      } finally {
        setLoadingModels((prev) => ({ ...prev, [providerId]: false }));
      }
    },
    [],
  );

  useEffect(() => {
    const missing = agentIds.filter((id) => !loadedConfigs[id]);
    if (missing.length > 0) {
      void useProviderConfigsStore.getState().loadConfigs(missing);
    }
  }, [agentIds, loadedConfigs]);

  useEffect(() => {
    if (!host.enabled) return;
    let cancelled = false;
    for (const id of agentIds) {
      const hasRegistered = providers.some((provider) => provider.id === id);
      if (
        !hasRegistered ||
        !loadedConfigs[id] ||
        !configs[id]?.enabled ||
        modelsByProvider[id] !== undefined
      ) {
        continue;
      }
      setLoadingModels((prev) => ({ ...prev, [id]: true }));
      void api
        .providerModels(id)
        .then((models) => {
          if (!cancelled) {
            setModelsByProvider((prev) => ({ ...prev, [id]: models }));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setModelsByProvider((prev) => ({ ...prev, [id]: [] }));
          }
        })
        .finally(() => {
          if (!cancelled) {
            setLoadingModels((prev) => ({ ...prev, [id]: false }));
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [
    agentIds,
    configs,
    host.enabled,
    loadedConfigs,
    modelsByProvider,
    providers,
  ]);

  const handleProbe = useCallback(
    async (providerId: string) => {
      if (
        !host.enabled ||
        !useProviderConfigsStore.getState().getConfig(providerId).enabled
      ) {
        return;
      }
      setProbingIds((prev) => ({ ...prev, [providerId]: true }));
      try {
        const probed = await probeProvider(providerId);
        await fetchModels(providerId, true);
        toast(
          `${probed.displayName || probed.id} 检测完成：${providerStatusLabels[probed.status]}`,
        );
      } catch (error) {
        reportError(error);
      } finally {
        setProbingIds((prev) => ({ ...prev, [providerId]: false }));
      }
    },
    [fetchModels, host.enabled, probeProvider],
  );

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
    <article
      className="provider-card ssh-host-card"
      data-host-enabled={host.enabled}
      aria-label={`${host.name} SSH 主机`}
    >
      <div className="provider-card-header ssh-host-header">
        <div className="provider-card-identity">
          <Server size={16} aria-hidden="true" />
          <strong className="provider-card-name">{host.name}</strong>
          <span className="ssh-address">
            {host.user ? `${host.user}@` : ""}
            {host.host}
            {host.port ? `:${host.port}` : ""}
          </span>
          {!host.enabled && (
            <span className="provider-status-badge" data-status="disabled">
              主机已停用
            </span>
          )}
        </div>
        <div className="provider-card-actions">
          <label
            className="provider-enable-control"
            htmlFor={`ssh-enabled-${host.id}`}
          >
            启用
            <Switch
              id={`ssh-enabled-${host.id}`}
              aria-label={`启用 SSH 主机 ${host.name}`}
              checked={host.enabled}
              disabled={busy}
              onCheckedChange={(enabled) =>
                void run(async () => {
                  await save({ ...host, enabled });
                  await useProvidersStore.getState().load();
                  if (enabled) {
                    const cfgState = useProviderConfigsStore.getState();
                    await Promise.all(
                      agentIds
                        .filter((id) => cfgState.getConfig(id).enabled)
                        .map((id) => fetchModels(id, true)),
                    );
                  }
                })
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
                      .map((id) => handleProbe(id)),
                  );
                }
              })
            }
          >
            测试连接
          </Button>
          <Button type="button" disabled={busy} onClick={edit}>
            编辑
          </Button>
          <Button
            type="button"
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            删除
          </Button>
        </div>
      </div>
      {result && <ConnectionResult result={result} />}
      <div className="ssh-agent-cards">
        {(["agy", "codex"] as const).map((kind) => {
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
              probing={Boolean(probingIds[providerId])}
              onProbe={handleProbe}
              onLoadModels={fetchModels}
              hostEnabled={host.enabled}
              sshHost={host}
              nested
            />
          );
        })}
      </div>
      <Dialog.Root
        open={confirming}
        onOpenChange={(open) => {
          if (!busy) setConfirming(open);
        }}
      >
        <Dialog.Content className="ssh-dialog">
          <Dialog.Title>移除 {host.name}？</Dialog.Title>
          <Dialog.Description>
            此主机上的项目和任务记录会保留，移除后无法连接这些项目。
          </Dialog.Description>
          <div className="ssh-dialog-actions">
            <Dialog.Close asChild>
              <Button disabled={busy}>取消</Button>
            </Dialog.Close>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void run(() => remove(host.id))}
            >
              移除主机
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>
    </article>
  );
}

export function SshHostsSection() {
  const hosts = useSshHostsStore((state) => state.hosts);
  const [editing, setEditing] = useState<SshHostConfig | null>();
  return (
    <section className="ssh-hosts-section" aria-labelledby="ssh-hosts-heading">
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="ssh-hosts-heading">SSH 远程主机与 Agent</h2>
          <p>连接 Linux 或 macOS 开发机上的 Antigravity 与 Codex。</p>
        </div>
        <Button onClick={() => setEditing(null)}>
          <Plus size={14} aria-hidden="true" /> 添加 SSH 主机
        </Button>
      </header>
      <div className="provider-card-list">
        {hosts.length === 0 && (
          <p className="settings-row-desc">尚未添加 SSH 主机。</p>
        )}
        {hosts.map((host) => (
          <HostCard key={host.id} host={host} edit={() => setEditing(host)} />
        ))}
      </div>
      {editing !== undefined && (
        <HostEditor initial={editing} close={() => setEditing(undefined)} />
      )}
    </section>
  );
}
