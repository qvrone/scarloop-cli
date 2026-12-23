// `scarloop scratch-test [--migrations <dir>] -- <command> [args...]`, the db.scratch_test throwaway Postgres with no
// harness and no sign-in, against the REAL native Postgres 14 and the real Rust sandbox runner. Skipped, with the
// reason, when either (or the pg driver) is missing, exactly as test/scratch-db.test.mjs. Fixtures live under
// ~/acp-scratch/ and go in finally.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const PG_BIN = '/opt/homebrew/opt/postgresql@14/bin';
const RUNTIME = join(here, '../dist/runtime.mjs');

function findSandbox() {
  const c = [process.env.SCARLOOP_SANDBOX_BIN,
    ...['target/release', 'target/debug', 'crates/scarloop-sandbox/target/release', 'crates/scarloop-sandbox/target/debug'].map((d) => join(repo, d, 'scarloop-sandbox'))];
  return c.find((p) => p && existsSync(p)) ?? null;
}
function findPgModules() {
  for (const base of [here, join(repo, 'libs/agent-runtime'), join(repo, 'apps/backend-api'), repo]) {
    try {
      let d = realpathSync(createRequire(join(base, 'noop.js')).resolve('pg'));
      while (d !== dirname(d)) {
        if (basename(d) === 'pg' && basename(dirname(d)) === 'node_modules') return dirname(d);
        d = dirname(d);
      }
    } catch { /* next */ }
  }
  return null;
}

const SANDBOX = findSandbox();
const PG_MODULES = findPgModules();
const skip = process.platform !== 'darwin' ? 'the scratch database is macOS only'
  : !['initdb', 'pg_ctl', 'postgres'].every((b) => existsSync(join(PG_BIN, b))) ? `native Postgres 14 is not at ${PG_BIN}`
  : !SANDBOX ? 'the scarloop-sandbox runner binary is not built (set SCARLOOP_SANDBOX_BIN or build crates/scarloop-sandbox)'
  : !PG_MODULES ? 'the pg driver is not installed'
  : !existsSync(RUNTIME) ? 'dist/runtime.mjs is not built (npm run build)'
  : false;
if (skip) console.log(`# scratch-test command tests skipped: ${skip}`);

/** A node --test style summary and the exit code; the test touches no database (the command's own job is the migrations). */
const SCRIPT = `'use strict';
const ok = process.argv[2] === 'pass';
console.log((ok ? 'ok' : 'not ok') + ' - the scratch-test command ran me');
console.log('# tests 1\\n# pass ' + (ok ? 1 : 0) + '\\n# fail ' + (ok ? 0 : 1));
process.exit(ok ? 0 : 1);
`;

function fixture(migration = 'CREATE TABLE notes(tenant text, body text);\n') {
  const base = join(homedir(), 'acp-scratch');
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, 'scratch-cmd-')));
  mkdirSync(join(dir, 'migrations'));
  writeFileSync(join(dir, 'migrations/001_t.sql'), migration);
  writeFileSync(join(dir, 't.cjs'), SCRIPT);
  return dir;
}

/** `scarloop scratch-test -- node t.cjs <mode>` in `dir` (the migrations folder is found: migrations/). */
async function scratchTest(dir, mode) {
  // A short tmpdir: the scratch Postgres's socket path must stay under the macOS limit (os.tmpdir() is read at call time).
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp';
  try {
    return await main(['scratch-test', '--', process.execPath, join(dir, 't.cjs'), mode], { cwd: dir, env: process.env, scarloopHome: join(dir, '.scarloop-home'), sandboxBinary: SANDBOX });
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
  }
}

test('SCR1: a passing test exits 0 "(passed)"; a failing test exits 1 "(failed)"; a broken migration exits 2 "(could_not_run)"', { skip, timeout: 300_000 }, async () => {
  const dir = fixture();
  const broken = fixture('CREATE TABLEX notes;\n');
  try {
    const pass = await scratchTest(dir, 'pass');
    assert.equal(pass.code, 0, pass.stdout + pass.stderr);
    assert.match(pass.stdout, /^exit 0 \(passed\)$/m);
    assert.match(pass.stdout, /^ok - the scratch-test command ran me$/m, 'the last lines of the output are printed');

    const fail = await scratchTest(dir, 'fail');
    assert.equal(fail.code, 1, fail.stdout + fail.stderr);
    assert.match(fail.stdout, /^exit 1 \(failed\)$/m);

    const bad = await scratchTest(broken, 'pass');
    assert.equal(bad.code, 2, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /\(could_not_run\)/);
    assert.match(bad.stdout, /migration 001_t\.sql failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(broken, { recursive: true, force: true });
  }
});

test('SCR1-usage: no `--` or no command is the usage line (exit 2), and a folder with no migrations says where it looked', async () => {
  const r = await main(['scratch-test', 'node', 't.cjs'], { cwd: process.cwd(), env: process.env });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /usage: scarloop scratch-test \[--migrations <dir>\] -- <command>/);
  assert.equal((await main(['scratch-test', '--'], { cwd: process.cwd(), env: process.env })).code, 2);
  mkdirSync(join(homedir(), 'acp-scratch'), { recursive: true });
  const empty = realpathSync(mkdtempSync(join(homedir(), 'acp-scratch', 'scr-empty-')));
  try {
    const none = await main(['scratch-test', '--', 'node', 'x.cjs'], { cwd: empty, env: process.env, sandboxBinary: SANDBOX });
    assert.equal(none.code, 2);
    assert.match(none.stderr, /no migrations folder \(looked in db\/migrations, migrations, sql\/migrations/);
  } finally { rmSync(empty, { recursive: true, force: true }); }
});
