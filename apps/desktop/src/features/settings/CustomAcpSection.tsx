import type {
  CustomAcpProviderConfig,
  ProviderProcessMode,
} from "@braid/protocol-ts";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import {
  Button,
  Dialog,
  IconButton,
  Input,
  Switch,
  Textarea,
  toast,
} from "../../components/ui";
import { useCustomAcpStore } from "../../stores/custom-acp";
import { useProvidersStore } from "../../stores/providers";
import { ProviderCard } from "./ProvidersSection";
import { providerStatusLabels, useProviderConfigsStore } from "./provider-meta";

const slugPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;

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
    : "操作失败，请重试。";
}

function CustomAcpDialog({
  config,
  onClose,
}: {
  config?: CustomAcpProviderConfig;
  onClose: () => void;
}) {
  const save = useCustomAcpStore((state) => state.save);
  const [name, setName] = useState(config?.displayName ?? "");
  const [slug, setSlug] = useState(config?.id ?? "");
  const [manualSlug, setManualSlug] = useState(Boolean(config));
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
  const nameInvalid = !name.trim() || [...name.trim()].length > 60;
  const slugInvalid = !slugPattern.test(id);
  const commandInvalid = !command.trim() || /[\r\n\0]/.test(command);
  const argsInvalid = args.includes("\0");
  const envInvalid = env.some(
    ({ key, value }) => /[=\r\n\0]/.test(key) || value.includes("\0"),
  );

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
      const saved = await save({
        id,
        displayName: name.trim(),
        command: command.trim(),
        args: args.split(/\r?\n/).filter((arg) => arg.trim()),
        env: env
          .filter(({ key }) => key.trim())
          .map(({ key, value }) => ({ key: key.trim(), value })),
        processMode,
        enabled,
      });
      const provider = useProvidersStore
        .getState()
        .providers.find((item) => item.id === `acp:${saved.id}`);
      const status = saved.enabled
        ? provider && providerStatusLabels[provider.status]
        : "已停用";
      toast(`${saved.displayName} 已保存${status ? ` · ${status}` : ""}`);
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
          {config ? "编辑自定义 ACP Agent" : "添加自定义 ACP Agent"}
        </Dialog.Title>
        <Dialog.Description>
          配置通过标准输入输出运行的 ACP 命令。
        </Dialog.Description>
        <form onSubmit={(event) => void submit(event)}>
          <fieldset className="custom-acp-form" disabled={saving}>
            <label className="provider-field" htmlFor="custom-acp-name">
              <span>展示名称</span>
              <Input
                id="custom-acp-name"
                value={name}
                placeholder="例如 Antigravity ACP"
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
                  展示名称须为 1 到 60 个字符。
                </span>
              )}
            </label>
            <label className="provider-field" htmlFor="custom-acp-slug">
              <span>标识 Slug</span>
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
              <span className="custom-acp-id" id="custom-acp-id">
                注册 ID <code>acp:{id || "<slug>"}</code>
              </span>
              {submitted && slugInvalid && (
                <span
                  className="provider-field-error"
                  id="custom-acp-slug-error"
                  role="alert"
                >
                  以小写字母或数字开头，最多 40
                  个字符，可用小写字母、数字、下划线和连字符。
                </span>
              )}
            </label>
            <label
              className="provider-field custom-acp-wide"
              htmlFor="custom-acp-command"
            >
              <span>可执行命令</span>
              <Input
                id="custom-acp-command"
                value={command}
                placeholder="agy 或 CLI 的完整路径"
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
                  请填写单行可执行命令或路径。
                </span>
              )}
            </label>
            <label
              className="provider-field custom-acp-wide"
              htmlFor="custom-acp-args"
            >
              <span>启动参数</span>
              <Textarea
                id="custom-acp-args"
                value={args}
                rows={3}
                spellCheck={false}
                placeholder={"acp\n每行一个参数"}
                onChange={(event) => setArgs(event.target.value)}
              />
              {submitted && argsInvalid && (
                <span className="provider-field-error" role="alert">
                  启动参数不能包含空字符。
                </span>
              )}
            </label>
            <fieldset className="custom-acp-env custom-acp-wide">
              <legend>环境变量</legend>
              <div className="provider-env-header">
                <span className="provider-config-note">
                  请勿填写 API Key、访问令牌或其他凭据。
                </span>
                <Button
                  onClick={() => {
                    setEnv([...env, { row: nextEnvRow, key: "", value: "" }]);
                    setNextEnvRow(nextEnvRow + 1);
                  }}
                >
                  <Plus size={13} aria-hidden="true" /> 添加变量
                </Button>
              </div>
              <div className="provider-env-list">
                {env.map((entry, index) => (
                  <div className="provider-env-row" key={entry.row}>
                    <Input
                      aria-label={`变量名 ${index + 1}`}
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
                      aria-label={`变量值 ${index + 1}`}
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
                      label={`移除变量 ${index + 1}`}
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
                  变量名不能含等号、换行或空字符，变量值不能含空字符。
                </span>
              )}
            </fieldset>
            <label className="ssh-field">
              <span>进程模式</span>
              <select
                value={processMode}
                onChange={(event) =>
                  setProcessMode(
                    event.target.value === "perTask" ? "perTask" : "shared",
                  )
                }
              >
                <option value="shared">共享进程池（默认）</option>
                <option value="perTask">每任务独立进程</option>
              </select>
            </label>
            <label
              className="provider-enable-control custom-acp-enabled"
              htmlFor="custom-acp-enabled"
            >
              <span>启用 Agent</span>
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
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={saving}>
              {saving ? "保存并检测中…" : "保存"}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function DeleteCustomAcpDialog({
  config,
  onClose,
}: {
  config: CustomAcpProviderConfig;
  onClose: () => void;
}) {
  const remove = useCustomAcpStore((state) => state.remove);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function confirm() {
    setDeleting(true);
    setError("");
    try {
      await remove(config.id);
      toast(`已删除 ${config.displayName}`);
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
        <Dialog.Title>删除自定义 Agent</Dialog.Title>
        <Dialog.Description>
          删除 {config.displayName}（acp:{config.id}）？历史任务将保留。
        </Dialog.Description>
        {error && (
          <div className="provider-field-error" role="alert">
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <Button disabled={deleting} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="danger"
            disabled={deleting}
            onClick={() => void confirm()}
          >
            {deleting ? "删除中…" : "确认删除"}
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
  const items = useCustomAcpStore((state) => state.items);
  const loading = useCustomAcpStore((state) => state.loading);
  const load = useCustomAcpStore((state) => state.load);
  const providers = useProvidersStore((state) => state.providers);
  const modelsByProvider = useProvidersStore((state) => state.modelsByProvider);
  const loadingModels = useProvidersStore((state) => state.loadingModels);
  const modelsFailed = useProvidersStore((state) => state.modelsFailed);
  const loadModels = useProvidersStore((state) => state.loadModels);
  const configs = useProviderConfigsStore((state) => state.configs);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);

  useEffect(() => {
    void load().catch(reportError);
  }, [load]);

  return (
    <section
      className="custom-acp-section"
      aria-labelledby="custom-acp-heading"
    >
      <header className="settings-section-header settings-section-header--row">
        <div>
          <h2 id="custom-acp-heading">自定义 ACP Agent</h2>
          <p>
            接入兼容 ACP 的本地 CLI，例如 <code>agy acp</code> 或{" "}
            <code>claude-code-acp</code>。请在 CLI 中完成登录。
          </p>
        </div>
        <Button onClick={() => setDialog({ kind: "add" })}>
          <Plus size={14} aria-hidden="true" />
          添加自定义 Agent
        </Button>
      </header>
      {items.length === 0 && (
        <p className="custom-acp-empty">
          {loading
            ? "正在加载自定义 Agent…"
            : "还没有自定义 Agent。添加 CLI 命令后即可在新建会话中选择。"}
        </p>
      )}
      {items.length > 0 && (
        <div className="provider-card-list">
          {items.map((item) => {
            const id = `acp:${item.id}`;
            const provider = providers.find((candidate) => candidate.id === id);
            const config = configs[id];
            const definition = config
              ? {
                  ...item,
                  enabled: config.enabled,
                  processMode: config.processMode,
                }
              : item;
            if (!provider)
              return (
                <p className="custom-acp-empty" key={id}>
                  {item.displayName} · 正在获取 Provider 状态…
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
                customAcp={{
                  command: [item.command, ...item.args]
                    .map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
                    .join(" "),
                  actions: (
                    <>
                      <Button
                        onClick={() =>
                          setDialog({ kind: "edit", config: definition })
                        }
                        aria-label={`编辑 ${item.displayName}`}
                      >
                        <Pencil size={13} aria-hidden="true" /> 编辑
                      </Button>
                      <IconButton
                        onClick={() =>
                          setDialog({ kind: "delete", config: definition })
                        }
                        label={`删除 ${item.displayName}`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </IconButton>
                    </>
                  ),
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
