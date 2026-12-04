import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient, makeCleanEnv } from './acp-client.mjs';
import { createTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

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

async function runApprovalTest() {
  console.log('\n=== Scenario 3 (Clean default settings via empty --gemini-dir): Command Approval Allow & Reject ===');
  const ws = createTempGitWorkspace('braid-spike-s3-clean-');
  const emptyGem = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-s3-gem-'));
  const recordPath = path.join(FIXTURES_DIR, 'spike-agy-03-approval.jsonl');
  const permissionsSeen = [];
  let decisionMode = 'allow_once';

  const client = new AcpClient({
    args: ['acp', '--gemini-dir', emptyGem, '--app-data-dir', 'antigravity-cli'],
    cwd: ws,
    env: makeCleanEnv(),
    recordPath,
    onNotification: (msg) => {
      const u = msg.params?.update;
      if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
        console.log(`  [${u.sessionUpdate}] id=${u.toolCallId} kind=${u.kind ?? '-'} status=${u.status ?? '-'} name=${u.name ?? '-'}`);
      }
    },
    onRequest: async (msg, cli) => {
      console.log(`  [agent->client req] ${msg.method} id=${msg.id}`);
      if (msg.method === 'session/request_permission') {
        console.log('    params:', JSON.stringify(msg.params, null, 2));
        const opts = msg.params?.options ?? [];
        const chosen = opts.find((o) => o.kind === decisionMode) ?? opts[0];
        permissionsSeen.push({ decisionMode, chosen, params: msg.params });
        console.log(`    -> replying selected optionId=${chosen?.optionId} (kind=${chosen?.kind})`);
        cli.replyResult(msg.id, {
          outcome: { outcome: 'selected', optionId: chosen.optionId },
        });
        return true;
      }
      return false;
    },
  }).start();

  const report = { workspace: ws, emptyGem };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew = await client.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    await client.request('session/set_model', { sessionId: sNew.sessionId, modelId: CHEAP_MODEL }, 15000);

    // Turn 1: Allow once (shell command modifying workspace)
    decisionMode = 'allow_once';
    report.turn1 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Use run_command to run: node -e "require(\'fs\').writeFileSync(\'ran_allow.txt\', \'ALLOWED\'); console.log(\'SPIKE_ALLOW_OK\')" and report the exact stdout.',
      }],
    }, 90000);
    report.allowFileExists = fs.existsSync(path.join(ws, 'ran_allow.txt'));

    // Turn 2: Reject once (shell command)
    decisionMode = 'reject_once';
    const beforeT2 = client.notifications.length;
    report.turn2 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Use run_command to run: node -e "require(\'fs\').writeFileSync(\'ran_reject.txt\', \'DENIED\'); console.log(\'SPIKE_REJECT_RUN\')" and report the stdout. Do not use any other tool.',
      }],
    }, 90000);
    report.rejectFileExists = fs.existsSync(path.join(ws, 'ran_reject.txt'));
    report.turn2Updates = client.notifications.slice(beforeT2).map((n) => n.params?.update).filter((u) => u && u.sessionUpdate !== 'available_commands_update');

    // Turn 3: Check if edit_file also asks permission in default mode under clean --gemini-dir
    decisionMode = 'allow_once';
    const permsBeforeEdit = permissionsSeen.length;
    report.turn3Edit = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Edit notes.txt to change status=draft to status=reviewed. Do not run commands.',
      }],
    }, 90000);
    report.editTriggeredPermissions = permissionsSeen.length - permsBeforeEdit;

    report.permissionsSeen = permissionsSeen;
    report.incomingRequests = client.incomingRequests;
    console.log('Clean approval test done! total perms=', permissionsSeen.length, 'allowExists=', report.allowFileExists, 'rejectExists=', report.rejectFileExists, 'editPerms=', report.editTriggeredPermissions);
  } finally {
    await client.close();
    cleanupTempDir(ws);
    cleanupTempDir(emptyGem);
  }

  // Also test --dangerously-skip-permissions under clean --gemini-dir
  console.log('\n=== Testing --dangerously-skip-permissions under clean --gemini-dir ===');
  const ws2 = createTempGitWorkspace('braid-spike-s3-skip-');
  const emptyGem2 = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-s3-gem2-'));
  const skipPerms = [];
  const c2 = new AcpClient({
    args: ['acp', '--dangerously-skip-permissions', '--gemini-dir', emptyGem2, '--app-data-dir', 'antigravity-cli'],
    cwd: ws2,
    env: makeCleanEnv(),
    recordPath: path.join(OUT_DIR, 'probe-skip-permissions.jsonl'),
    onRequest: async (msg, cli) => {
      skipPerms.push(msg);
      if (msg.method === 'session/request_permission') {
        const allowOpt = msg.params?.options?.find((o) => o.kind === 'allow_once') ?? msg.params?.options?.[0];
        cli.replyResult(msg.id, { outcome: { outcome: 'selected', optionId: allowOpt.optionId } });
        return true;
      }
      return false;
    },
  }).start();

  try {
    await c2.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew2 = await c2.request('session/new', { cwd: ws2, mcpServers: [] }, 30000);
    report.skipPermModes = sNew2.modes;
    report.skipPermConfigOptions = sNew2.configOptions;
    await c2.request('session/set_model', { sessionId: sNew2.sessionId, modelId: CHEAP_MODEL }, 15000);
    report.skipPermPrompt = await c2.request('session/prompt', {
      sessionId: sNew2.sessionId,
      prompt: [{
        type: 'text',
        text: 'Use run_command to run: node -e "console.log(\'SKIP_OK\')" and reply with the output.',
      }],
    }, 90000);
    report.skipPermsCount = skipPerms.length;
    console.log('--dangerously-skip-permissions done: permsCount=', skipPerms.length, 'currentModeId=', sNew2.modes?.currentModeId);
  } finally {
    await c2.close();
    cleanupTempDir(ws2);
    cleanupTempDir(emptyGem2);
  }

  fs.writeFileSync(path.join(OUT_DIR, 'approval-clean-report.json'), JSON.stringify(report, null, 2), 'utf8');
}

runApprovalTest().catch((err) => {
  console.error(err);
  process.exit(1);
});
