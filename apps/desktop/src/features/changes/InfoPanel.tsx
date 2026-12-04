import type { TaskEventEnvelope } from "@braid/protocol-ts";
import { invoke } from "@tauri-apps/api/core";
import { Copy, FolderSearch } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  ProviderDot,
  ScrollArea,
  toast,
} from "../../components/ui";
import { api, isMockApi } from "../../lib/ipc";
import { useProvidersStore } from "../../stores/providers";
import { useSelectedTask } from "../../stores/ui";
import "./changes.css";

interface CumulativeTokens {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  turns: number;
}

const approvalLabels: Record<string, string> = {
  ask: "询问",
  autoEdit: "自动编辑",
  fullAuto: "全自动",
};

const EVENT_PAGE_SIZE = 1000;

function addTurnUsage(
  acc: CumulativeTokens,
  envelope: TaskEventEnvelope,
): CumulativeTokens {
  if (envelope.event.type !== "turnCompleted" || !envelope.event.usage) {
    return acc;
  }
  const { input, output, cached, reasoning } = envelope.event.usage;
  return {
    input: acc.input + input,
    output: acc.output + output,
    cached: acc.cached + (cached ?? 0),
    reasoning: acc.reasoning + (reasoning ?? 0),
    turns: acc.turns + 1,
  };
}

function errorMessage(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String(err.message);
  }
  return String(err);
}

async function copyToClipboard(text: string, label: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("当前环境不支持剪贴板写入");
    }
    toast(`已复制${label}`);
  } catch (err) {
    toast(`复制失败：${errorMessage(err)}`, "error");
  }
}

/** Right-panel Info tab: task metadata, token totals, and raw log access. */
export function InfoPanel() {
  const task = useSelectedTask();
  const providers = useProvidersStore((s) => s.providers);
  const [rawLogPath, setRawLogPath] = useState<string | null>(null);
  const [tokens, setTokens] = useState<CumulativeTokens>({
    input: 0,
    output: 0,
    cached: 0,
    reasoning: 0,
    turns: 0,
  });

  const taskId = task?.id ?? null;

  useEffect(() => {
    if (!taskId) {
      setRawLogPath(null);
      return;
    }
    let cancelled = false;
    void api
      .diagnosticsRawLog(taskId)
      .then((path) => {
        if (!cancelled) setRawLogPath(path);
      })
      .catch(() => {
        if (!cancelled) setRawLogPath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId]);

  useEffect(() => {
    const empty: CumulativeTokens = {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      turns: 0,
    };
    setTokens(empty);
    if (!taskId) return;

    let cancelled = false;
    let maxSeq = 0;
    let hydrated = false;
    const buffered: TaskEventEnvelope[] = [];

    const unsubscribe = api.onTaskEvent((env) => {
      if (cancelled || env.taskId !== taskId) return;
      if (!hydrated) {
        buffered.push(env);
        return;
      }
      if (env.seq <= maxSeq) return;
      maxSeq = env.seq;
      if (env.event.type === "turnCompleted" && env.event.usage) {
        setTokens((prev) => addTurnUsage(prev, env));
      }
    });

    void (async () => {
      let acc = empty;
      let afterSeq = 0;
      while (!cancelled) {
        const page = await api.taskEvents(taskId, afterSeq, EVENT_PAGE_SIZE);
        if (cancelled || page.length === 0) break;
        for (const env of page) {
          if (env.seq > maxSeq) maxSeq = env.seq;
          acc = addTurnUsage(acc, env);
        }
        afterSeq = page[page.length - 1].seq;
        if (page.length < EVENT_PAGE_SIZE) break;
      }
      if (cancelled) return;
      for (const env of buffered) {
        if (env.seq > maxSeq) {
          maxSeq = env.seq;
          acc = addTurnUsage(acc, env);
        }
      }
      hydrated = true;
      setTokens(acc);
    })().catch(() => {
      hydrated = true;
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [taskId]);

  const providerInfo = useMemo(
    () => providers.find((item) => item.id === task?.provider),
    [providers, task?.provider],
  );

  if (!task) {
    return (
      <div className="info-panel">
        <EmptyState title="未选择任务" />
      </div>
    );
  }

  const totalTokens = tokens.input + tokens.output;
  const createdText = new Date(task.createdAt).toLocaleString("zh-CN");

  const revealLogInExplorer = async () => {
    if (!rawLogPath) return;
    if (!isMockApi) {
      try {
        await invoke("plugin:opener|reveal_item_in_dir", { path: rawLogPath });
        return;
      } catch {
        // Fall through to workspace explorer target when opener plugin is absent.
      }
    }
    try {
      await api.workspaceOpenExternal(task.workspaceId, "explorer");
      if (isMockApi) {
        toast(`模拟环境已定位到日志目录：${rawLogPath}`);
      }
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  return (
    <section className="info-panel" aria-label="任务信息">
      <ScrollArea className="info-panel-scroll">
        <dl className="info-list">
          <div className="info-row">
            <dt className="info-label">Provider</dt>
            <dd className="info-value">
              <ProviderDot provider={task.provider} />
              <span>{providerInfo?.displayName ?? task.provider}</span>
              <Chip>
                {task.mode ?? "默认"} ·{" "}
                {approvalLabels[task.approvalPolicy] ?? task.approvalPolicy}
              </Chip>
              {task.approvalPolicy === "fullAuto" && (
                <Chip className="info-badge-danger">全自动</Chip>
              )}
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">模型</dt>
            <dd className="info-value">
              <code>{task.model ?? "默认"}</code>
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">会话 ID</dt>
            <dd className="info-value">
              <code>{task.providerSessionId ?? "尚未建立"}</code>
              {task.providerSessionId && (
                <IconButton
                  label="复制会话 ID"
                  onClick={() =>
                    void copyToClipboard(
                      task.providerSessionId ?? "",
                      "会话 ID",
                    )
                  }
                >
                  <Copy size={12} />
                </IconButton>
              )}
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">工作目录 (cwd)</dt>
            <dd className="info-value">
              <code>{task.cwd}</code>
              <IconButton
                label="复制工作目录"
                onClick={() => void copyToClipboard(task.cwd, "工作目录")}
              >
                <Copy size={12} />
              </IconButton>
            </dd>
          </div>

          {task.worktree && (
            <div className="info-row">
              <dt className="info-label">Worktree 分支</dt>
              <dd className="info-value">
                <code>{task.worktree.branch}</code>
                <span>← {task.worktree.baseBranch}</span>
              </dd>
            </div>
          )}

          <div className="info-row">
            <dt className="info-label">创建时间</dt>
            <dd className="info-value">{createdText}</dd>
          </div>

          <div className="info-row">
            <dt className="info-label">累计 Token</dt>
            <dd className="info-token-grid">
              <div>
                <span>输入</span>
                <strong>{tokens.input.toLocaleString()}</strong>
              </div>
              <div>
                <span>输出</span>
                <strong>{tokens.output.toLocaleString()}</strong>
              </div>
              <div>
                <span>缓存</span>
                <strong>{tokens.cached.toLocaleString()}</strong>
              </div>
              <div>
                <span>推理</span>
                <strong>{tokens.reasoning.toLocaleString()}</strong>
              </div>
              <div>
                <span>合计</span>
                <strong>{totalTokens.toLocaleString()}</strong>
              </div>
              <div>
                <span>完成轮次</span>
                <strong>{tokens.turns}</strong>
              </div>
            </dd>
          </div>

          <div className="info-row">
            <dt className="info-label">原始日志路径</dt>
            <dd className="info-value">
              <code>{rawLogPath ?? "加载中…"}</code>
            </dd>
            {rawLogPath && (
              <div className="info-actions">
                <Button
                  onClick={() =>
                    void copyToClipboard(rawLogPath, "原始日志路径")
                  }
                >
                  <Copy size={12} aria-hidden="true" />
                  复制路径
                </Button>
                <Button onClick={() => void revealLogInExplorer()}>
                  <FolderSearch size={12} aria-hidden="true" />
                  在资源管理器中定位
                </Button>
              </div>
            )}
          </div>
        </dl>
      </ScrollArea>
    </section>
  );
}
