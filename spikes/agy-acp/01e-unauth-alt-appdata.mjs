import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from './acp-client.mjs';
import { createTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'spikes', 'agy-acp', 'output');
fs.mkdirSync(OUT_DIR, { recursive: true });

function makeCleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(AGY_|ANTIGRAVITY_|JETSKI_|GEMINI|GOOGLE_API|GOOGLE_APPLICATION|EFC_)/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  return { ...env, ...extra };
}

async function runCase(label, args) {
  const ws = createTempGitWorkspace(`braid-spike-1e-${label}-`);
  const emptyGem = fs.mkdtempSync(path.join(os.tmpdir(), `braid-spike-1e-gem-${label}-`));
  const logFile = path.join(OUT_DIR, `probe-1e-${label}.log`);
  const finalArgs = args.map((a) => (a === '__GEM__' ? emptyGem : a === '__LOG__' ? logFile : a));
  const c = new AcpClient({
    args: finalArgs,
    cwd: ws,
    env: makeCleanEnv(),
    recordPath: path.join(OUT_DIR, `probe-1e-${label}.jsonl`),
    onStderr: (line) => console.log(`  [${label} stderr]`, line),
  }).start();

  const res = { label, args: finalArgs };
  try {
    res.initialize = await c.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'braid-spike', version: '0.0.1' },
    }, 15000);
    console.log(`[${label}] initialize OK`);

    try {
      const lr = await c.request('session/list', { cwd: ws }, 15000);
      res.sessionList = { ok: true, result: lr };
      console.log(`[${label}] session/list OK:`, JSON.stringify(lr));
    } catch (err) {
      res.sessionList = { ok: false, error: err.rpcError ?? err.message };
      console.log(`[${label}] session/list ERR:`, JSON.stringify(res.sessionList.error));
    }

    try {
      const nr = await c.request('session/new', { cwd: ws, mcpServers: [] }, 15000);
      res.sessionNew = { ok: true, sessionId: nr.sessionId, modelsCount: nr.models?.availableModels?.length ?? 0 };
      console.log(`[${label}] session/new OK:`, JSON.stringify(res.sessionNew));
    } catch (err) {
      res.sessionNew = { ok: false, error: err.rpcError ?? err.message };
      console.log(`[${label}] session/new ERR:`, JSON.stringify(res.sessionNew.error));
    }
  } finally {
    await c.close();
    cleanupTempDir(ws);
    cleanupTempDir(emptyGem);
  }
  return res;
}

async function main() {
  const report = {};
  report.altAppDataDir = await runCase('alt-appdata', [
    'acp',
    '--gemini-dir', '__GEM__',
    '--app-data-dir', 'braid-spike-unauth-nonexistent',
    '--log-file', '__LOG__',
  ]);
  report.altCliDir = await runCase('alt-clidir', [
    'acp',
    '--gemini-dir', '__GEM__',
    '--app-data-dir', 'braid-spike-unauth-nonexistent',
    '--cli_dir_name', 'braid-spike-unauth-cli',
    '--log-file', '__LOG__',
  ]);
  fs.writeFileSync(path.join(OUT_DIR, 'probe-1e-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('Done.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
