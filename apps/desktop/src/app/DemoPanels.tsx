import type { Task } from "@braid/protocol-ts";
import { ArrowUpRight, GitBranch, Square } from "lucide-react";
import { Button, Chip, Kbd, ProviderDot, Textarea } from "../components/ui";
import { useTasksStore } from "../stores/tasks";
import { useUiStore } from "../stores/ui";
import { reportError } from "./actions";

const fileChanges = [
  ["M", "src/auth/login.ts", "+40", "−12"],
  ["A", "src/auth/otp.ts", "+64", ""],
  ["M", "tests/auth/login.spec.ts", "+24", "−6"],
  ["D", "src/legacy/basic-auth.ts", "", "−23"],
];
const lines = [
  "   const { email, password, mode } = req.body;",
  "-  const user = await users.findByEmail(email);",
  "-  if (!user || !check(password, user.hash)) throw unauthorized();",
  "+  const user = await users.findByEmail(email);",
  '+  if (mode === "otp") {',
  "+    if (!(await verifyOtp(email, req.body.code))) throw unauthorized();",
  "+  } else if (!user || !check(password, user.hash)) {",
  "+    throw unauthorized();",
  "+  }",
  "   return issueSession(user);",
];

/** Disposable visual fixture for conversation features being built in parallel. */
export function DemoConversation({ task }: { task: Task }) {
  const otp = task.id === "demo-otp";
  const running = task.status === "running";
  const cancel = () => {
    void useTasksStore.getState().cancel(task.id).catch(reportError);
  };
  return (
    <>
      <header className="demo-conversation-header">
        <strong>{task.title}</strong>
        <Chip>
          <ProviderDot provider={task.provider} />
          {task.provider}
          {task.model && ` · ${task.model} (High)`}
        </Chip>
        <Chip>询问</Chip>
        {task.worktree && (
          <Chip title={task.worktree.path}>
            <GitBranch size={12} />
            {task.worktree.branch}
          </Chip>
        )}
        {running && (
          <Button variant="danger" data-braid-stop onClick={cancel}>
            <Square size={11} />
            停止
          </Button>
        )}
        <Button disabled>
          <ArrowUpRight size={12} />
          编辑器
        </Button>
      </header>
      <div className="demo-stream">
        <div className="demo-stream-inner">
          {otp ? (
            <>
              <div className="demo-message">
                <small>你 · 13:02</small>把登录流程改成支持邮箱
                OTP，保留原密码登录作为备选。参考{" "}
                <code>@src/auth/login.ts</code>
              </div>
              <div className="demo-event">▸ 思考 12s</div>
              <div className="demo-event">
                ▧ 读取了 4 个文件{" "}
                <code>login.ts, session.ts, mailer.ts, routes.ts</code>
              </div>
              <div className="demo-plan">
                <small>计划</small>
                <s>☑ 分析现有登录流程</s>
                <s>☑ 新增 OTP 生成与校验服务</s>
                <strong>◐ 改造登录接口与前端表单</strong>
                <span>☐ 补充单元测试并运行</span>
              </div>
              <div className="demo-event">
                ✎ 编辑 <code>src/auth/otp.ts</code>{" "}
                <span className="diff-add">+64</span>
              </div>
              <div className="demo-event">
                ✎ 编辑 <code>src/auth/login.ts</code>{" "}
                <span className="diff-add">+40</span>
                <span className="diff-del">−12</span>
              </div>
              <div className="demo-event">
                $ <code>pnpm test auth</code>{" "}
                <span className="diff-add">✓ 退出码 0</span>
              </div>
              <pre className="demo-console">
                {
                  "PASS  tests/auth/otp.spec.ts (6 tests)\nPASS  tests/auth/login.spec.ts (11 tests)\nTests: 17 passed, 17 total"
                }
              </pre>
              <p>
                OTP 服务已完成，登录接口现在支持 <code>mode: "otp"</code>
                。接下来改造前端表单。
              </p>
            </>
          ) : (
            <div className="demo-message">
              <small>你</small>
              {task.title}
            </div>
          )}
        </div>
      </div>
      <div className="demo-composer" data-braid-composer>
        {otp && running && (
          <div className="demo-queue">
            ◷ 排队中 (1) · 完成后顺便更新 README 里的登录说明
          </div>
        )}
        <div className="demo-composer-box">
          <Textarea
            rows={1}
            data-braid-composer-input
            aria-label="会话输入"
            placeholder="继续输入，@ 引用文件，/ 使用命令"
          />
          <div>
            <span>
              <ProviderDot provider={task.provider} />
              {task.provider}
            </span>
            <span>{task.model}</span>
            <span>强度 高</span>
            <span>询问</span>
            {running ? (
              <Button variant="danger" onClick={cancel}>
                ■
              </Button>
            ) : (
              <Kbd>Enter</Kbd>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

export function DemoChanges({ task }: { task: Task }) {
  const setView = useUiStore((state) => state.setView);
  if (task.id !== "demo-otp")
    return <p className="demo-summary">没有文件改动</p>;
  return (
    <div className="demo-changes">
      <div className="demo-summary">
        <span>
          整个任务 · 4 个文件 <span className="diff-add">+128</span>{" "}
          <span className="diff-del">−41</span>
        </span>
        <Button onClick={() => setView("review")}>↗ 全屏审阅</Button>
      </div>
      <div>
        {fileChanges.map(([kind, path, add, del], index) => (
          <div className="demo-file" key={path} data-selected={index === 0}>
            <span data-kind={kind}>{kind}</span>
            <code>{path}</code>
            <span className="diff-add">{add}</span>
            <span className="diff-del">{del}</span>
          </div>
        ))}
      </div>
      <div className="demo-diff">
        <div>@@ -10,8 +10,14 @@ export async function login(req)</div>
        {lines.map((line) => (
          <code key={line} data-kind={line[0]}>
            {line}
          </code>
        ))}
        <div>@@ -42,3 +48,4 @@</div>
      </div>
      <footer className="demo-worktree">
        <Button variant="primary" disabled>
          合并到 main
        </Button>
        <Button disabled>提交</Button>
        <Button disabled>丢弃</Button>
      </footer>
    </div>
  );
}
