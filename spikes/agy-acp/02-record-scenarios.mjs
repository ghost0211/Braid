import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AcpClient, makeCleanEnv, sleep } from './acp-client.mjs';
import { createTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures', 'raw');
const OUT_DIR = path.join(REPO_ROOT, 'spikes', 'agy-acp', 'output');
fs.mkdirSync(FIXTURES_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const CHEAP_MODEL = 'gemini-4-hydrogen-low';
const CHEAP_THINK_MODEL = 'gemini-4-hydrogen-medium';

const MINIMAL_CLIENT_INIT = {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
  clientInfo: { name: 'braid-spike', version: '0.0.1' },
};

function summarizeUpdates(notifications) {
  const counts = {};
  for (const n of notifications) {
    const k = n.params?.update?.sessionUpdate ?? n.method;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
}

/**
 * Scenario 1: Pure Q&A (with brief reasoning prompt to observe agent_thought_chunk + agent_message_chunk)
 */
async function recordQa() {
  console.log('\n=== Scenario 1: Pure Q&A ===');
  const ws = createTempGitWorkspace('braid-spike-s1-qa-');
  const recordPath = path.join(FIXTURES_DIR, 'spike-agy-01-qa.jsonl');
  const client = new AcpClient({
    args: ['acp'],
    cwd: ws,
    env: makeCleanEnv(),
    recordPath,
    onNotification: (msg) => {
      const u = msg.params?.update;
      if (u?.sessionUpdate === 'agent_thought_chunk') process.stdout.write('[T]');
      else if (u?.sessionUpdate === 'agent_message_chunk') process.stdout.write('[M]');
    },
  }).start();

  const summary = { scenario: '01-qa', recordPath, workspace: ws };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew = await client.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    await client.request('session/set_model', { sessionId: sNew.sessionId, modelId: CHEAP_THINK_MODEL }, 15000);

    const pRes = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Do not use any tools. Compute 17 * 23 + 19 step by step briefly, then give the final number.',
      }],
    }, 60000);
    console.log('');
    summary.promptResult = pRes;
    summary.updateCounts = summarizeUpdates(client.notifications);
    summary.incomingRequests = client.incomingRequests;
    summary.stderrLines = client.stderrLines;
    console.log('S1 done:', JSON.stringify(summary.updateCounts), 'stopReason=', pRes.stopReason);
  } finally {
    await client.close();
    cleanupTempDir(ws);
  }
  return summary;
}

/**
 * Scenario 2: Read and edit file (default mode first -> then accept-edits mode)
 */
async function recordFileEdit() {
  console.log('\n=== Scenario 2: Read and Edit File ===');
  const ws = createTempGitWorkspace('braid-spike-s2-edit-');
  const recordPath = path.join(FIXTURES_DIR, 'spike-agy-02-file-edit.jsonl');
  const permissionsSeen = [];

  const client = new AcpClient({
    args: ['acp'],
    cwd: ws,
    env: makeCleanEnv(),
    recordPath,
    onNotification: (msg) => {
      const u = msg.params?.update;
      if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
        console.log(`  [S2 ${u.sessionUpdate}] id=${u.toolCallId} kind=${u.kind ?? '-'} status=${u.status ?? '-'} title=${u.title ?? '-'}`);
      }
    },
    onRequest: async (msg, cli) => {
      console.log(`  [S2 agent->client req] ${msg.method} id=${msg.id}`);
      if (msg.method === 'session/request_permission') {
        permissionsSeen.push(msg.params);
        const opts = msg.params?.options ?? [];
        const allowOpt = opts.find((o) => o.kind === 'allow_once') ?? opts[0];
        console.log(`    -> auto-approving with optionId=${allowOpt?.optionId} (${allowOpt?.kind})`);
        cli.replyResult(msg.id, {
          outcome: { outcome: 'selected', optionId: allowOpt.optionId },
        });
        return true;
      }
      return false; // return -32601 for fs/* or terminal/*
    },
  }).start();

  const summary = { scenario: '02-file-edit', recordPath, workspace: ws };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew = await client.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    await client.request('session/set_model', { sessionId: sNew.sessionId, modelId: CHEAP_MODEL }, 15000);

    // Turn 1 in default mode: read src/calc.js and add subtract(a, b)
    const p1 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Read src/calc.js and add an exported function subtract(a, b) that returns a - b. Do not run any shell commands.',
      }],
    }, 90000);
    summary.turn1Result = p1;
    summary.turn1Permissions = permissionsSeen.length;

    // Turn 2: switch mode to accept-edits and modify notes.txt
    await client.request('session/set_mode', { sessionId: sNew.sessionId, modeId: 'accept-edits' }, 15000);
    const permsBeforeTurn2 = permissionsSeen.length;
    const p2 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'In notes.txt, change status=draft to status=done. Do not run any shell commands.',
      }],
    }, 90000);
    summary.turn2Result = p2;
    summary.turn2Permissions = permissionsSeen.length - permsBeforeTurn2;

    summary.gitDiff = execFileSync('git', ['diff'], { cwd: ws, encoding: 'utf8', windowsHide: true });
    summary.permissionsSeen = permissionsSeen;
    summary.updateCounts = summarizeUpdates(client.notifications);
    summary.incomingRequestMethods = client.incomingRequests.map((r) => r.method);
    summary.stderrLines = client.stderrLines;
    console.log('S2 done:', JSON.stringify(summary.updateCounts), 'perms turn1/turn2=', summary.turn1Permissions, '/', summary.turn2Permissions);
  } finally {
    await client.close();
    cleanupTempDir(ws);
  }
  return summary;
}

/**
 * Scenario 3: Command execution approval (allow_once in Turn 1, reject_once in Turn 2)
 */
async function recordApproval() {
  console.log('\n=== Scenario 3: Command Approval (Allow Once & Reject Once) ===');
  const ws = createTempGitWorkspace('braid-spike-s3-appr-');
  const recordPath = path.join(FIXTURES_DIR, 'spike-agy-03-approval.jsonl');
  const permissionsSeen = [];
  let decisionMode = 'allow_once';

  const client = new AcpClient({
    args: ['acp'],
    cwd: ws,
    env: makeCleanEnv(),
    recordPath,
    onNotification: (msg) => {
      const u = msg.params?.update;
      if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
        console.log(`  [S3 ${u.sessionUpdate}] id=${u.toolCallId} kind=${u.kind ?? '-'} status=${u.status ?? '-'} title=${u.title ?? '-'}`);
      }
    },
    onRequest: async (msg, cli) => {
      console.log(`  [S3 agent->client req] ${msg.method} id=${msg.id}`);
      if (msg.method === 'session/request_permission') {
        const opts = msg.params?.options ?? [];
        const chosen = opts.find((o) => o.kind === decisionMode) ?? opts[0];
        permissionsSeen.push({ decisionMode, chosen, params: msg.params });
        console.log(`    -> replying with ${decisionMode}: optionId=${chosen?.optionId} (${chosen?.name})`);
        cli.replyResult(msg.id, {
          outcome: { outcome: 'selected', optionId: chosen.optionId },
        });
        return true;
      }
      return false;
    },
  }).start();

  const summary = { scenario: '03-approval', recordPath, workspace: ws };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew = await client.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    await client.request('session/set_model', { sessionId: sNew.sessionId, modelId: CHEAP_MODEL }, 15000);

    // Turn 1: Allow once (use a mutating/non-readonly shell command like writing a temp marker via node so agy definitely asks permission!)
    decisionMode = 'allow_once';
    const p1 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Run the shell command: node -e "const fs=require(\'fs\'); fs.writeFileSync(\'ran_allow.txt\', \'ALLOWED\'); console.log(\'SPIKE_ALLOW_OK\')" and report its output.',
      }],
    }, 90000);
    summary.turn1Result = p1;
    summary.allowMarkerExists = fs.existsSync(path.join(ws, 'ran_allow.txt'));

    // Turn 2: Reject once
    decisionMode = 'reject_once';
    const notifsBeforeTurn2 = client.notifications.length;
    const p2 = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Run the shell command: node -e "const fs=require(\'fs\'); fs.writeFileSync(\'ran_reject.txt\', \'SHOULD_NOT_EXIST\'); console.log(\'SPIKE_REJECT_RUN\')" and report its output. Do not write the file with any other tool.',
      }],
    }, 90000);
    summary.turn2Result = p2;
    summary.rejectMarkerExists = fs.existsSync(path.join(ws, 'ran_reject.txt'));
    summary.turn2AgentText = client.notifications
      .slice(notifsBeforeTurn2)
      .filter((n) => n.params?.update?.sessionUpdate === 'agent_message_chunk')
      .map((n) => n.params.update.content?.text ?? '')
      .join('');

    summary.permissionsSeen = permissionsSeen;
    summary.updateCounts = summarizeUpdates(client.notifications);
    summary.incomingRequestMethods = client.incomingRequests.map((r) => r.method);
    summary.stderrLines = client.stderrLines;
    console.log('S3 done:', JSON.stringify(summary.updateCounts), 'perms=', permissionsSeen.length, 'allowExists=', summary.allowMarkerExists, 'rejectExists=', summary.rejectMarkerExists);
  } finally {
    await client.close();
    cleanupTempDir(ws);
  }
  return summary;
}

/**
 * Scenario 4: Mid-stream cancel via session/cancel
 */
async function recordCancel() {
  console.log('\n=== Scenario 4: Mid-stream Cancel ===');
  const ws = createTempGitWorkspace('braid-spike-s4-cancel-');
  const recordPath = path.join(FIXTURES_DIR, 'spike-agy-04-cancel.jsonl');
  let sessionId = null;
  let chunkCount = 0;
  let cancelSent = false;
  let chunksAfterCancel = 0;

  const client = new AcpClient({
    args: ['acp'],
    cwd: ws,
    env: makeCleanEnv(),
    recordPath,
    onNotification: (msg, cli) => {
      const u = msg.params?.update;
      if (!u) return;
      if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
        chunkCount++;
        if (cancelSent) {
          chunksAfterCancel++;
        } else if (sessionId && chunkCount >= 2) {
          cancelSent = true;
          console.log(`  [S4] sending session/cancel after chunk #${chunkCount} (${u.sessionUpdate})`);
          cli.notify('session/cancel', { sessionId });
        }
      }
    },
  }).start();

  const summary = { scenario: '04-cancel', recordPath, workspace: ws };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew = await client.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    sessionId = sNew.sessionId;
    await client.request('session/set_model', { sessionId, modelId: CHEAP_THINK_MODEL }, 15000);

    const pRes = await client.request('session/prompt', {
      sessionId,
      prompt: [{
        type: 'text',
        text: 'Do not use any tools. Write a detailed numbered list from 1 to 200 where each item has a full English sentence explaining a different computer science concept.',
      }],
    }, 60000);
    await sleep(500);
    summary.promptResult = pRes;
    summary.cancelSent = cancelSent;
    summary.chunkCount = chunkCount;
    summary.chunksAfterCancel = chunksAfterCancel;
    summary.updateCounts = summarizeUpdates(client.notifications);
    summary.stderrLines = client.stderrLines;
    console.log('S4 done: stopReason=', pRes.stopReason, 'cancelSent=', cancelSent, 'chunksAfterCancel=', chunksAfterCancel);
  } finally {
    await client.close();
    cleanupTempDir(ws);
  }
  return summary;
}

/**
 * Scenario 5: Plan mode / structured plan updates & dangerously-skip-permissions check
 */
async function recordPlan() {
  console.log('\n=== Scenario 5: Plan Mode / Plan Updates ===');
  const ws = createTempGitWorkspace('braid-spike-s5-plan-');
  const recordPath = path.join(FIXTURES_DIR, 'spike-agy-05-plan.jsonl');

  const client = new AcpClient({
    args: ['acp'],
    cwd: ws,
    env: makeCleanEnv(),
    recordPath,
    onNotification: (msg) => {
      const u = msg.params?.update;
      if (u && !['available_commands_update', 'agent_message_chunk', 'agent_thought_chunk'].includes(u.sessionUpdate)) {
        console.log(`  [S5 ${u.sessionUpdate}]`, JSON.stringify(u).slice(0, 200));
      }
    },
    onRequest: async (msg, cli) => {
      if (msg.method === 'session/request_permission') {
        const opts = msg.params?.options ?? [];
        const allowOpt = opts.find((o) => o.kind === 'allow_once') ?? opts[0];
        cli.replyResult(msg.id, { outcome: { outcome: 'selected', optionId: allowOpt.optionId } });
        return true;
      }
      return false;
    },
  }).start();

  const summary = { scenario: '05-plan', recordPath, workspace: ws };
  try {
    await client.request('initialize', MINIMAL_CLIENT_INIT, 30000);
    const sNew = await client.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    await client.request('session/set_model', { sessionId: sNew.sessionId, modelId: CHEAP_THINK_MODEL }, 15000);
    await client.request('session/set_mode', { sessionId: sNew.sessionId, modeId: 'plan' }, 15000);

    const pRes = await client.request('session/prompt', {
      sessionId: sNew.sessionId,
      prompt: [{
        type: 'text',
        text: 'Create a brief 3-step plan to add unit tests and a multiply function to src/calc.js. Use your step/plan checklist tool if available, then summarize in 3 short bullets.',
      }],
    }, 90000);
    summary.promptResult = pRes;
    summary.updateCounts = summarizeUpdates(client.notifications);
    summary.incomingRequests = client.incomingRequests;
    summary.stderrLines = client.stderrLines;
    console.log('S5 done:', JSON.stringify(summary.updateCounts), 'stopReason=', pRes.stopReason);
  } finally {
    await client.close();
    cleanupTempDir(ws);
  }
  return summary;
}

async function main() {
  const results = [];
  results.push(await recordQa());
  results.push(await recordFileEdit());
  results.push(await recordApproval());
  results.push(await recordCancel());
  results.push(await recordPlan());

  const outPath = path.join(OUT_DIR, 'scenarios-summary.json');
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2), 'utf8');
  console.log('\nAll scenarios recorded. Summary:', outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
