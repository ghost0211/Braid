import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AcpClient, getProcessTreeStats, makeCleanEnv, sleep } from './acp-client.mjs';
import { createTempGitWorkspace, createNamedTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures', 'raw');
const OUT_DIR = path.join(REPO_ROOT, 'spikes', 'agy-acp', 'output');
fs.mkdirSync(FIXTURES_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const CHEAP_MODEL = 'gemini-4-hydrogen-low';
const MINIMAL_CLIENT_INIT = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'braid-spike', version: '0.0.1' },
};

function summarizeTree(tree) {
  const totalWorkingSetMB = Number(tree.reduce((s, p) => s + (p.workingSetMB ?? 0), 0).toFixed(2));
  const totalPrivateMB = Number(tree.reduce((s, p) => s + (p.privateMB ?? 0), 0).toFixed(2));
  return {
    processCount: tree.length,
    totalWorkingSetMB,
    totalPrivateMB,
    processes: tree.map((p) => ({
      pid: p.pid,
      ppid: p.ppid,
      name: p.name,
      workingSetMB: p.workingSetMB,
      privateMB: p.privateMB,
      commandLine: p.commandLine,
    })),
  };
}

/**
 * Part A (Q11): Clean single-session memory profile across lifecycle stages
 */
async function measureMemoryProfile() {
  console.log('\n=== [Q11] Measuring agy acp Memory Profile ===');
  const ws = createTempGitWorkspace('braid-spike-mem-');
  const client = new AcpClient({
    args: ['acp'],
    cwd: ws,
    env: makeCleanEnv(),
    recordPath: path.join(OUT_DIR, 'probe-mem.jsonl'),
  }).start();

  const profile = {};
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    await sleep(1000);
    profile.afterInitializeIdle = summarizeTree(getProcessTreeStats(client.proc.pid));
    console.log('  afterInitializeIdle:', profile.afterInitializeIdle.processCount, 'procs, WS=', profile.afterInitializeIdle.totalWorkingSetMB, 'MB');

    const sNew = await client.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    await sleep(3000);
    profile.afterSessionNewIdle = summarizeTree(getProcessTreeStats(client.proc.pid));
    console.log('  afterSessionNewIdle:', profile.afterSessionNewIdle.processCount, 'procs, WS=', profile.afterSessionNewIdle.totalWorkingSetMB, 'MB');

    await client.request('session/set_model', { sessionId: sNew.sessionId, modelId: CHEAP_MODEL }, 15000);
    const pRes = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{ type: 'text', text: 'Do not use any tools. Reply with exactly one sentence explaining what JSON-RPC is.' }],
    }, 60000);
    profile.promptStopReason = pRes.stopReason;
    profile.afterOneTurnImmediate = summarizeTree(getProcessTreeStats(client.proc.pid));
    console.log('  afterOneTurnImmediate:', profile.afterOneTurnImmediate.processCount, 'procs, WS=', profile.afterOneTurnImmediate.totalWorkingSetMB, 'MB');

    await sleep(5000);
    profile.afterOneTurnSettled5s = summarizeTree(getProcessTreeStats(client.proc.pid));
    console.log('  afterOneTurnSettled5s:', profile.afterOneTurnSettled5s.processCount, 'procs, WS=', profile.afterOneTurnSettled5s.totalWorkingSetMB, 'MB');
  } finally {
    await client.close();
    cleanupTempDir(ws);
  }
  return profile;
}

/**
 * Part B (Q10): Two concurrent sessions in 1 process (default vs --process-per-session)
 */
async function testDualSessions(modeLabel, extraArgs) {
  console.log(`\n=== [Q10] Dual Sessions (${modeLabel}) ===`);
  const wsA = createTempGitWorkspace('braid-spike-dual-a-', { 'marker.txt': 'WORKSPACE_ALPHA_111\n' });
  const wsB = createTempGitWorkspace('braid-spike-dual-b-', { 'marker.txt': 'WORKSPACE_BETA_222\n' });
  const perSessionUpdates = {};
  const timeline = [];

  const client = new AcpClient({
    args: ['acp', ...extraArgs],
    cwd: wsA,
    env: makeCleanEnv(),
    recordPath: path.join(OUT_DIR, `probe-dual-${modeLabel}.jsonl`),
    onNotification: (msg) => {
      const sid = msg.params?.sessionId;
      const kind = msg.params?.update?.sessionUpdate;
      if (!sid) return;
      if (!perSessionUpdates[sid]) perSessionUpdates[sid] = [];
      perSessionUpdates[sid].push(msg.params.update);
      if (kind === 'agent_message_chunk' || kind === 'tool_call') {
        timeline.push({ ts: Date.now(), sid, kind });
      }
    },
    onRequest: async (msg, cli) => {
      if (msg.method === 'session/request_permission') {
        const allowOpt = msg.params?.options?.find((o) => o.kind === 'allow_once') ?? msg.params?.options?.[0];
        cli.replyResult(msg.id, { outcome: { outcome: 'selected', optionId: allowOpt.optionId } });
        return true;
      }
      return false;
    },
  }).start();

  const report = { modeLabel, args: ['acp', ...extraArgs], wsA, wsB };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    report.treeAfterInit = summarizeTree(getProcessTreeStats(client.proc.pid));

    const sA = await client.request('session/new', { cwd: wsA, mcpServers: [] }, 30000);
    await sleep(1000);
    report.treeAfterSession1 = summarizeTree(getProcessTreeStats(client.proc.pid));

    const sB = await client.request('session/new', { cwd: wsB, mcpServers: [] }, 30000);
    await sleep(1000);
    report.treeAfterSession2 = summarizeTree(getProcessTreeStats(client.proc.pid));

    report.sessionA = sA.sessionId;
    report.sessionB = sB.sessionId;
    console.log(`  [${modeLabel}] procs: init=${report.treeAfterInit.processCount} -> s1=${report.treeAfterSession1.processCount} (WS=${report.treeAfterSession1.totalWorkingSetMB}MB) -> s2=${report.treeAfterSession2.processCount} (WS=${report.treeAfterSession2.totalWorkingSetMB}MB)`);

    await Promise.all([
      client.request('session/set_model', { sessionId: sA.sessionId, modelId: CHEAP_MODEL }, 15000),
      client.request('session/set_model', { sessionId: sB.sessionId, modelId: CHEAP_MODEL }, 15000),
    ]);

    const tStart = Date.now();
    const [resA, resB] = await Promise.all([
      client.request('session/prompt', {
        sessionId: sA.sessionId,
        prompt: [{ type: 'text', text: 'Read marker.txt in your workspace and reply with only its exact contents.' }],
      }, 90000).then((r) => ({ ok: true, ms: Date.now() - tStart, result: r })).catch((e) => ({ ok: false, ms: Date.now() - tStart, error: e.message })),
      client.request('session/prompt', {
        sessionId: sB.sessionId,
        prompt: [{ type: 'text', text: 'Read marker.txt in your workspace and reply with only its exact contents.' }],
      }, 90000).then((r) => ({ ok: true, ms: Date.now() - tStart, result: r })).catch((e) => ({ ok: false, ms: Date.now() - tStart, error: e.message })),
    ]);

    report.treeAfterConcurrentPrompts = summarizeTree(getProcessTreeStats(client.proc.pid));
    report.promptA = resA;
    report.promptB = resB;

    const getText = (sid) =>
      (perSessionUpdates[sid] ?? [])
        .filter((u) => u.sessionUpdate === 'agent_message_chunk')
        .map((u) => u.content?.text ?? '')
        .join('')
        .trim();

    report.textA = getText(sA.sessionId);
    report.textB = getText(sB.sessionId);
    report.timelineOrder = timeline.map((e) => `${e.sid === sA.sessionId ? 'A' : 'B'}:${e.kind}`);
    console.log(`  [${modeLabel}] textA=${JSON.stringify(report.textA)} (${resA.ms}ms), textB=${JSON.stringify(report.textB)} (${resB.ms}ms)`);
    console.log(`  [${modeLabel}] timeline:`, report.timelineOrder.join(' -> '));

    // Close session A and inspect if worker process exits under --process-per-session
    try {
      await client.request('session/close', { sessionId: sA.sessionId }, 15000);
      await sleep(1500);
      report.treeAfterCloseSession1 = summarizeTree(getProcessTreeStats(client.proc.pid));
      console.log(`  [${modeLabel}] after session/close(A): procs=${report.treeAfterCloseSession1.processCount}, WS=${report.treeAfterCloseSession1.totalWorkingSetMB}MB`);
    } catch (err) {
      report.closeSession1Error = err.message;
    }

    report.stderrLines = client.stderrLines;
  } finally {
    await client.close();
    cleanupTempDir(wsA);
    cleanupTempDir(wsB);
  }
  return report;
}

/**
 * Part C (Q12): Windows specifics — Chinese & spaces in path/filename/content, shell Chinese output, stderr
 */
async function testWindowsSpecifics() {
  console.log('\n=== [Q12] Windows Specifics: Chinese & Spaces Path, UTF-8 Encoding, stderr ===');
  const { rootToClean, workspaceDir } = createNamedTempGitWorkspace(
    path.join('braid 测试 空间', '项目 一 alpha'),
    {
      '说明 文档.txt': '标题=逸舟测试\n状态=草稿\n备注=包含中文与空格路径\n',
      'README.md': '# 中文路径测试\n',
    }
  );
  const recordPath = path.join(FIXTURES_DIR, 'spike-agy-06-windows-cjk.jsonl');
  const emptyGem = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-win-gem-'));

  const client = new AcpClient({
    args: ['acp', '--dangerously-skip-permissions', '--gemini-dir', emptyGem, '--app-data-dir', 'antigravity-cli'],
    cwd: workspaceDir,
    env: makeCleanEnv(),
    recordPath,
  }).start();

  const report = { workspaceDir, recordPath };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew = await client.request('session/new', { cwd: workspaceDir, mcpServers: [] }, 30000);
    report.sessionId = sNew.sessionId;
    await client.request('session/set_model', { sessionId: sNew.sessionId, modelId: CHEAP_MODEL }, 15000);

    // Turn 1: Read & edit Chinese filename with spaces and Chinese text
    report.turn1 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: '读取"说明 文档.txt"，把"状态=草稿"改为"状态=已完成"，并简短用中文回复确认。不要执行 shell 命令。',
      }],
    }, 90000);

    // Turn 2: Run shell command outputting UTF-8 Chinese text to check PowerShell/Windows encoding
    report.turn2 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: '使用 run_command 执行命令：node -e "console.log(\'中文输出验证_OK_🚀\')"，然后原样复述输出。',
      }],
    }, 90000);

    report.editedFileContent = fs.readFileSync(path.join(workspaceDir, '说明 文档.txt'), 'utf8');
    report.gitStatus = execFileSync('git', ['status', '--short'], { cwd: workspaceDir, encoding: 'utf8', windowsHide: true });

    // Extract all tool_call / tool_call_update locations, titles, diff paths, and outputs
    report.toolSamples = client.notifications
      .map((n) => n.params?.update)
      .filter((u) => u && (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update'))
      .map((u) => ({
        sessionUpdate: u.sessionUpdate,
        name: u.name,
        status: u.status,
        title: u.title,
        locations: u.locations,
        diffPaths: (u.content ?? []).filter((c) => c.type === 'diff').map((c) => c.path),
        textOutputs: (u.content ?? []).filter((c) => c.type === 'content').map((c) => c.content?.text),
      }));

    report.agentReplies = client.notifications
      .map((n) => n.params?.update)
      .filter((u) => u && u.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.content?.text ?? '')
      .join('');

    report.stderrLines = client.stderrLines;
    report.nonJsonStdoutLines = client.nonJsonStdoutLines;

    // Also test session/list to see how CJK/space cwd is formatted
    const listRes = await client.request('session/list', { cwd: workspaceDir }, 15000);
    report.sessionListEntries = listRes.sessions;

    console.log('  editedFileContent:', JSON.stringify(report.editedFileContent));
    console.log('  agentReplies:', JSON.stringify(report.agentReplies));
    console.log('  stderrLines count:', report.stderrLines.length);
  } finally {
    await client.close();
    cleanupTempDir(rootToClean);
    cleanupTempDir(emptyGem);
  }

  // Additional stderr probe: check what stderr prints on normal default run vs invalid --log-file
  console.log('\n--- [Q12b] stderr probe with bad --log-file (to observe fallback stderr logging) ---');
  const wsErr = createTempGitWorkspace('braid-spike-stderr-');
  const cErr = new AcpClient({
    args: ['acp', '--log-file', 'Z:\\nonexistent_drive_xyz\\bad.log'],
    cwd: wsErr,
    env: makeCleanEnv(),
  }).start();
  try {
    await cErr.request('initialize', MINIMAL_CLIENT_INIT, 15000);
    await sleep(500);
    report.badLogFileStderr = cErr.stderrLines;
    console.log('  badLogFileStderr count:', cErr.stderrLines.length);
  } catch (err) {
    report.badLogFileError = err.message;
    report.badLogFileStderr = cErr.stderrLines;
  } finally {
    await cErr.close();
    cleanupTempDir(wsErr);
  }

  return report;
}

async function main() {
  const fullReport = {};
  fullReport.memoryProfile = await measureMemoryProfile();
  fullReport.dualDefault = await testDualSessions('default', []);
  fullReport.dualProcessPerSession = await testDualSessions('process-per-session', ['--process-per-session']);
  fullReport.windowsSpecifics = await testWindowsSpecifics();

  const outPath = path.join(OUT_DIR, 'concurrency-mem-win-report.json');
  fs.writeFileSync(outPath, JSON.stringify(fullReport, null, 2), 'utf8');
  console.log('\nAll Q10/Q11/Q12 tests complete! Report:', outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
