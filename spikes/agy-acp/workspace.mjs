import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Create a disposable git repository under the OS temp directory so agy never touches the Braid repo.
 */
export function createTempGitWorkspace(prefix = 'braid-spike-agy-', files = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return initGitRepo(dir, files);
}

/**
 * Create a disposable git repository at a custom relative subdir under OS temp (e.g. with Chinese & spaces).
 */
export function createNamedTempGitWorkspace(subPath, files = null) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-win-'));
  const dir = path.join(base, subPath);
  fs.mkdirSync(dir, { recursive: true });
  return { rootToClean: base, workspaceDir: initGitRepo(dir, files) };
}

function initGitRepo(dir, files) {
  const defaultFiles = files ?? {
    'README.md': '# Demo Project\n\nThis is a temporary test repository for ACP reconnaissance.\n',
    'src/calc.js': 'export function add(a, b) {\n  return a + b;\n}\n',
    'notes.txt': 'version=1\nstatus=draft\n',
  };

  for (const [rel, content] of Object.entries(defaultFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }

  const runGit = (args) =>
    execFileSync('git', args, { cwd: dir, stdio: 'pipe', windowsHide: true, encoding: 'utf8' });

  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.name', 'Braid Spike']);
  runGit(['config', 'user.email', 'spike@example.invalid']);
  runGit(['add', '-A']);
  runGit(['commit', '-m', 'Initial commit']);
  return dir;
}

export function cleanupTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`Warning: failed to remove temp dir ${dir}: ${err.message}`);
  }
}
