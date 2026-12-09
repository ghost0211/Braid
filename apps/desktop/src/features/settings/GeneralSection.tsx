import type { ApprovalPolicy, Effort, MergeStrategy } from "@braid/protocol-ts";
import { ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { reportError } from "../../app/actions";
import { Button, Input, Select, Switch } from "../../components/ui";
import { useProvidersStore } from "../../stores/providers";
import { useSettingsStore } from "../../stores/settings";
import {
  alignEffortForModel,
  effortLabels,
  useProviderModels,
} from "../composer/options";
import { NotificationSettings } from "../notifications/NotificationSettings";
import { providerStatusLabels } from "./provider-meta";

const AUTO_PROVIDER_VALUE = "__auto__";
const FOLLOW_DEFAULT_VALUE = "__default__";
const allEfforts = Object.keys(effortLabels) as Effort[];

const approvalOptions: readonly {
  value: ApprovalPolicy;
  label: string;
  description: string;
}[] = [
  {
    value: "ask",
    label: "每次询问",
    description: "执行命令或敏感操作时弹出审批卡片，由你逐次确认。",
  },
  {
    value: "autoEdit",
    label: "自动接受编辑",
    description: "工作区内文件编辑自动通过，执行外部命令仍需审批。",
  },
  {
    value: "fullAuto",
    label: "全自动",
    description: "自动通过全部权限请求并在独立进程运行，存在高风险。",
  },
];

const mergeStrategyOptions: readonly {
  value: MergeStrategy;
  label: string;
}[] = [
  { value: "noFf", label: "保留分支历史（--no-ff）" },
  { value: "squash", label: "压缩为单个提交（--squash）" },
];

const editorPresets: readonly { label: string; value: string | null }[] = [
  { label: "系统默认", value: null },
  { label: "VS Code", value: "code" },
  { label: "Antigravity", value: "antigravity" },
  { label: "Cursor", value: "cursor" },
];

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** General preferences section backed by useSettingsStore. */
export function GeneralSection() {
  const settings = useSettingsStore((state) => state.settings);
  const save = useSettingsStore((state) => state.save);
  const providers = useProvidersStore((state) => state.providers);
  const { models } = useProviderModels(settings.defaultProvider ?? undefined);

  const [editorDraft, setEditorDraft] = useState(settings.externalEditor ?? "");
  const [concurrencyDraft, setConcurrencyDraft] = useState(
    String(settings.maxConcurrentTasks),
  );
  const [reclaimDraft, setReclaimDraft] = useState(
    String(settings.idleReclaimMinutes),
  );

  useEffect(() => {
    setEditorDraft(settings.externalEditor ?? "");
  }, [settings.externalEditor]);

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
    { value: AUTO_PROVIDER_VALUE, label: "自动选择（首个可用）" },
    ...providers.map((provider) => ({
      value: provider.id,
      label:
        provider.status === "ready"
          ? provider.displayName || provider.id
          : `${provider.displayName || provider.id}（${providerStatusLabels[provider.status]}）`,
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
    { value: FOLLOW_DEFAULT_VALUE, label: "跟随 Agent 默认" },
    ...models.map(({ id, displayName }) => ({ value: id, label: displayName })),
  ];
  if (defaultModelId && !defaultModel) {
    modelOptions.push({
      value: defaultModelId,
      label: `${defaultModelId}（当前不可用）`,
    });
  }

  const effortOptions = [
    { value: FOLLOW_DEFAULT_VALUE, label: "跟随模型默认" },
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
        <h2 id="settings-general-h">通用</h2>
        <p>配置新建会话、审批策略、Worktree 默认行为与资源回收参数。</p>
      </header>

      <fieldset className="settings-group">
        <legend className="settings-row-label">新建会话默认配置</legend>
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">默认 Agent</span>
            <span className="settings-row-desc">
              新建会话时使用，项目可指定自己的默认 Agent。
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label="默认 Agent"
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

        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">默认模型</span>
            {!settings.defaultProvider && (
              <span className="settings-row-desc">
                选择具体默认 Agent 后可指定默认模型
              </span>
            )}
          </div>
          <div className="settings-row-control">
            <Select
              label="默认模型"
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

        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">默认思考档位</span>
            {effortDisabled && (
              <span className="settings-row-desc">
                当前所选模型不支持调整思考档位
              </span>
            )}
          </div>
          <div className="settings-row-control">
            <Select
              label="默认思考档位"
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
        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <span className="settings-row-label">默认审批策略</span>
            <span className="settings-row-desc">
              新任务的默认权限处理方式，可在单个任务内随时调整。
            </span>
          </div>
          <div
            className="settings-segmented"
            role="radiogroup"
            aria-label="默认审批策略"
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
                  <span className="settings-segment-title">{option.label}</span>
                  <span className="settings-segment-desc">
                    {option.description}
                  </span>
                </label>
              );
            })}
          </div>
          {settings.defaultApprovalPolicy === "fullAuto" && (
            <div className="settings-danger-banner" role="alert">
              <ShieldAlert size={15} aria-hidden="true" />
              <span>
                全自动模式已启用：新任务将自动批准命令与文件改动，请确保仅在可信仓库或独立
                worktree 中使用。
              </span>
            </div>
          )}
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <label className="settings-row-label" htmlFor="setting-enter-send">
              按 Enter 发送消息
            </label>
            <span className="settings-row-desc">
              {settings.enterToSend
                ? "当前：Enter 发送，Shift+Enter 换行。"
                : "当前：Ctrl+Enter 发送，Enter 换行。"}
            </span>
          </div>
          <div className="settings-row-control">
            <Switch
              id="setting-enter-send"
              aria-label="按 Enter 发送消息"
              checked={settings.enterToSend}
              onCheckedChange={(checked) => commit({ enterToSend: checked })}
            />
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-default-use-worktree"
            >
              新建 Git 任务默认启用 Worktree
            </label>
            <span className="settings-row-desc">
              开启后，在新建聊天页选择 Git 项目工作区时默认打开隔离 Worktree
              开关。
            </span>
          </div>
          <div className="settings-row-control">
            <Switch
              id="setting-default-use-worktree"
              aria-label="新建 Git 任务默认启用 Worktree"
              checked={settings.defaultUseWorktree}
              onCheckedChange={(checked) =>
                commit({ defaultUseWorktree: checked })
              }
            />
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">Worktree 默认合并策略</span>
            <span className="settings-row-desc">
              控制打开 Worktree 合并弹窗时的默认合并策略，合并前仍可临时切换。
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label="Worktree 默认合并策略"
              value={settings.defaultMergeStrategy}
              options={[...mergeStrategyOptions]}
              onValueChange={(value) =>
                commit({ defaultMergeStrategy: value as MergeStrategy })
              }
            />
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">关闭主窗口时</span>
            <span className="settings-row-desc">
              关闭到 Windows 系统托盘可让任务在后台继续运行。
            </span>
          </div>
          <div className="settings-row-control">
            <Select
              label="关闭主窗口时"
              value={settings.closeToTray ? "tray" : "exit"}
              options={[
                { value: "tray", label: "最小化到系统托盘（默认）" },
                { value: "exit", label: "退出应用" },
              ]}
              onValueChange={(value) =>
                commit({ closeToTray: value === "tray" })
              }
            />
          </div>
        </div>

        <div className="settings-row settings-row--stacked">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-external-editor"
            >
              外部编辑器命令
            </label>
            <span className="settings-row-desc">
              点击“在编辑器中打开”时执行的命令或可执行文件路径，留空跟随系统默认。
            </span>
          </div>
          <div className="settings-editor-field">
            <Input
              id="setting-external-editor"
              placeholder="例如 code、antigravity 或完整可执行路径"
              value={editorDraft}
              onChange={(event) => {
                const next = event.target.value;
                setEditorDraft(next);
                commit({ externalEditor: next.trim() || null });
              }}
            />
            <div className="settings-preset-list">
              {editorPresets.map((preset) => {
                const active =
                  (settings.externalEditor ?? null) === preset.value;
                return (
                  <Button
                    key={preset.label}
                    variant={active ? "primary" : "default"}
                    className="settings-preset-btn"
                    onClick={() => {
                      setEditorDraft(preset.value ?? "");
                      commit({ externalEditor: preset.value });
                    }}
                  >
                    {preset.label}
                  </Button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-max-concurrent"
            >
              并发任务上限
            </label>
            <span
              className="settings-row-desc"
              id="setting-max-concurrent-desc"
            >
              同时处于运行状态的任务最大数量（0–20），设为 0
              表示不限制并发，超出后新任务自动排队。
            </span>
          </div>
          <div className="settings-row-control settings-stepper">
            <Button
              aria-label="减少并发任务上限"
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
              aria-label="增加并发任务上限"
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

        <div className="settings-row">
          <div className="settings-row-info">
            <label
              className="settings-row-label"
              htmlFor="setting-idle-reclaim"
            >
              空闲回收时间（分钟）
            </label>
            <span className="settings-row-desc">
              任务空闲超过该时长后回收底层 Agent 进程，设为 0 表示不自动回收。
            </span>
          </div>
          <div className="settings-row-control settings-unit-input">
            <Input
              id="setting-idle-reclaim"
              type="number"
              min={0}
              max={240}
              className="settings-number-input"
              value={reclaimDraft}
              onChange={(event) => {
                const raw = event.target.value;
                setReclaimDraft(raw);
                const parsed = Number(raw);
                if (raw !== "" && Number.isFinite(parsed)) {
                  commit({ idleReclaimMinutes: clampInt(parsed, 0, 240) });
                }
              }}
              onBlur={() => {
                const parsed = Number(reclaimDraft);
                const clamped = Number.isFinite(parsed)
                  ? clampInt(parsed, 0, 240)
                  : settings.idleReclaimMinutes;
                setReclaimDraft(String(clamped));
                if (clamped !== settings.idleReclaimMinutes) {
                  commit({ idleReclaimMinutes: clamped });
                }
              }}
            />
            <span className="settings-unit">分钟</span>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-label">界面语言</span>
            <span className="settings-row-desc">
              多语言切换计划于 M4 支持。
            </span>
          </div>
          <div className="settings-row-control">
            <span className="settings-readonly-value">
              简体中文 ({settings.locale})
            </span>
          </div>
        </div>
      </div>
      <NotificationSettings />
    </section>
  );
}
