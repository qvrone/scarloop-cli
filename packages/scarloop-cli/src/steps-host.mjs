// `scarloop steps`: what CODE can read about the current folder. These are the host facts of the reasoner (repo_test_cmd, whether
// tests exist, git state). The model never supplies them: a statement about them in its reply is dropped (steps.ts HOST_KEYS).
// Read-only: it reads a few small files and asks git two questions; it writes nothing and runs no project command.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', 'coverage']);
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^test_.+\.py$)|(?:_test\.(?:py|go)$)|(?:^.+_spec\.rb$)|(?:Test\.java$)/;
const MAX_ENTRIES = 3000;
const MAX_DEPTH = 5;
/** `npm init` writes this placeholder as the test script; it is not a test command. */
const NPM_STUB = /no test specified/i;

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

/** The project's test command and where it came from, or null. First match wins, in this order. */
export function detectTestCommand(folder) {
  const pkg = read(join(folder, 'package.json'));
  if (pkg !== null) {
    let scripts = null;
    try { scripts = JSON.parse(pkg)?.scripts ?? null; } catch { scripts = null; }
    const t = scripts && typeof scripts.test === 'string' ? scripts.test.trim() : '';
    if (t && !NPM_STUB.test(t)) return { cmd: 'npm test', from: 'package.json scripts.test' };
  }
  if (existsSync(join(folder, 'Cargo.toml'))) return { cmd: 'cargo test', from: 'Cargo.toml' };
  if (existsSync(join(folder, 'go.mod'))) return { cmd: 'go test ./...', from: 'go.mod' };
  const py = ['pytest.ini', 'tox.ini', 'setup.cfg', 'pyproject.toml'].find((f) => {
    const t = read(join(folder, f));
    return t !== null && (f === 'pytest.ini' || /\[(?:tool\.)?pytest/.test(t));
  });
  if (py) return { cmd: 'pytest', from: py };
  const mk = read(join(folder, 'Makefile'));
  if (mk !== null && /^test\s*:/m.test(mk)) return { cmd: 'make test', from: 'Makefile target test' };
  return null;
}

/** How many test files the folder holds (a bounded walk that skips dependencies and build output). */
export function countTestFiles(folder) {
  let n = 0;
  let seen = 0;
  const walk = (dir, depth) => {
    let names;
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (seen >= MAX_ENTRIES) return;
      seen += 1;
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (depth < MAX_DEPTH && !SKIP_DIRS.has(name) && !name.startsWith('.')) walk(p, depth + 1); } else if (TEST_FILE.test(name)) n += 1;
    }
  };
  walk(folder, 0);
  return n;
}

const git = (folder, args, run) => { try { return String(run('git', args, { cwd: folder, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })).trim(); } catch { return null; } };

/** git state: inside a work tree, the branch, and how many files differ from the last commit. Null fields when git cannot say. */
export function gitState(folder, run = execFileSync) {
  const inside = git(folder, ['rev-parse', '--is-inside-work-tree'], run) === 'true';
  if (!inside) return { inside: false, branch: null, changed: null };
  const branch = git(folder, ['rev-parse', '--abbrev-ref', 'HEAD'], run);
  const status = git(folder, ['status', '--porcelain'], run);
  return { inside: true, branch: branch && branch !== 'HEAD' ? branch : null, changed: status === null ? null : status.split('\n').filter(Boolean).length };
}

/**
 * The HostFacts the reasoner is given. `tools` is what this local run offers (a shell for commands); no tracker is
 * offered in a folder, so a ticket-triage job honestly reports "cannot run here" instead of pretending. `scratchDb`:
 * Whether a scratch database can run here (route-folder.mjs scratchDbReady); not a tool.
 */
export function readHostFacts(folder, { run = execFileSync, scratch = () => false } = {}) {
  const t = detectTestCommand(folder);
  return { folder, testCmd: t?.cmd ?? null, testCmdFrom: t?.from ?? null, testFiles: countTestFiles(folder), git: gitState(folder, run), tools: ['shell_run'], scratchDb: scratch() === true };
}
