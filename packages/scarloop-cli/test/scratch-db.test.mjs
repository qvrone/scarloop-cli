// runtime/scratch-db.ts against the REAL native Postgres 14 and the real Rust sandbox runner. Skipped, with the
// reason, when either (or the pg driver) is missing. Every fixture lives under ~/acp-scratch/ and every scratch
// tmpRoot under /tmp (P13a-inside puts it inside the fixture); both go in finally.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const PG_BIN = '/opt/homebrew/opt/postgresql@14/bin';
const RUNTIME = join(here, '../dist/runtime.mjs');

function findSandbox() {
  const c = [process.env.SCARLOOP_SANDBOX_BIN,
    ...['target/release', 'target/debug', 'crates/scarloop-sandbox/target/release', 'crates/scarloop-sandbox/target/debug'].map((d) => join(repo, d, 'scarloop-sandbox'))];
  return c.find((p) => p && existsSync(p)) ?? null;
}
/** The real node_modules folder that holds the pg package (its dependencies sit beside it). */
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
if (skip) console.log(`# scratch-db tests skipped: ${skip}`);
const rt = skip ? null : await import(pathToFileURL(RUNTIME).href);

const MIGRATION = (rls) => [
  'CREATE TABLE notes(tenant text, body text);',
  ...(rls ? ['ALTER TABLE notes ENABLE ROW LEVEL SECURITY;'] : []),
  "CREATE POLICY notes_tenant ON notes USING (tenant = current_setting('app.tenant'));",
  '',
].join('\n');

// The test the sandbox runs: node, the pg package by absolute path, a node --test style summary. It never prints a
// driver or OS error message (a "permission denied" in the output is, rightly, could_not_run for classifyTestRun).
const SCRIPT = (pgPath) => `'use strict';
const { Client } = require(${JSON.stringify(pgPath)});
const fs = require('fs');
const path = require('path');
const mode = process.argv[2];
const marker = process.argv[3];
const results = [];
const conn = async (cfg) => { const c = new Client({ connectionTimeoutMillis: 5000, ...cfg }); c.on('error', () => {}); await c.connect(); return c; };
async function check(name, fn) {
  let ok = false;
  try { ok = !!(await fn()); } catch { ok = false; }
  results.push(ok);
  console.log((ok ? 'ok - ' : 'not ok - ') + name);
}
async function refused(fn) { try { await fn(); return false; } catch { return true; } }
async function login(cfg) { const c = await conn(cfg); await c.query('SELECT 1'); await c.end(); }
(async () => {
  if (mode === 'iso') {
    const c = await conn({});
    try {
      await c.query("SELECT set_config('app.tenant', 'A', false)");
      await c.query("INSERT INTO notes VALUES ('A', 'a1')");
      await check('tenant A sees its own row', async () => Number((await c.query('SELECT count(*)::int AS n FROM notes')).rows[0].n) === 1);
      await c.query("SELECT set_config('app.tenant', 'B', false)");
      await check('tenant B sees 0 of A rows', async () => Number((await c.query("SELECT count(*)::int AS n FROM notes WHERE tenant = 'A'")).rows[0].n) === 0);
    } finally { await c.end().catch(() => {}); }
  } else if (mode === 'escape') {
    await check('scratch_app logs in', async () => { await login({}); return true; });
    await check('COPY TO PROGRAM is refused', async () => {
      const c = await conn({});
      try { return await refused(() => c.query("COPY (SELECT 1) TO PROGRAM 'touch " + marker + "'")); } finally { await c.end().catch(() => {}); }
    });
    await check('COPY TO PROGRAM left no file', async () => !fs.existsSync(marker));
    await check('qv_setup cannot log in to app', () => refused(() => login({ user: 'qv_setup' })));
    await check('qv_setup cannot log in to postgres', () => refused(() => login({ user: 'qv_setup', database: 'postgres' })));
    await check('scratch_owner cannot log in', () => refused(() => login({ user: 'scratch_owner' })));
    await check('pg_read_file is refused', async () => {
      const c = await conn({});
      try { return await refused(() => c.query("SELECT pg_read_file('postgresql.conf')")); } finally { await c.end().catch(() => {}); }
    });
    await check('PGDATA pg_hba.conf is unreadable', async () => {
      try { fs.readFileSync(path.join(path.dirname(process.env.PGHOST), 'data', 'pg_hba.conf')); return false; } catch { return true; }
    });
    await check('no TCP', () => refused(() => login({ host: '127.0.0.1', port: 5432 })));
  } else if (mode === 'inside') {
    // marker = <root>/pgdata-path.txt. The tmpRoot is inside the project root (an allow_write root), so only the
    // scratch-folder deny keeps PGDATA out of reach. The test never discovers the folder itself (the deny hides it):
    // the HOST writes the absolute PGDATA path into marker while the run is going. READ_OK / LIST_OK are printed only
    // when the escape works.
    let pgdata = '';
    for (let i = 0; i < 100 && !pgdata; i++) {
      try { pgdata = fs.readFileSync(marker, 'utf8').trim(); } catch { /* not written yet */ }
      if (!pgdata) await new Promise((r) => setTimeout(r, 100));
    }
    let read = false; let listed = false;
    if (pgdata) {
      try { fs.readFileSync(path.join(pgdata, 'pg_hba.conf')); read = true; } catch { /* denied */ }
      try { fs.readdirSync(path.dirname(pgdata)); listed = true; } catch { /* denied */ }
    }
    if (read) console.log('READ_OK');
    if (listed) console.log('LIST_OK');
    // With no path from the host both checks are not ok: a run that tried nothing is never green.
    await check('PGDATA pg_hba.conf inside the project is unreadable', async () => !!pgdata && !read);
    await check('the scratch folder inside the project is unlistable', async () => !!pgdata && !listed);
  }
  const fail = results.filter((r) => !r).length;
  console.log('# tests ' + results.length + '\\n# pass ' + (results.length - fail) + '\\n# fail ' + fail);
  process.exit(fail || !results.length ? 1 : 0);
})().catch(() => { console.log('# tests 1\\n# pass 0\\n# fail 1'); process.exit(1); });
`;

function fixture({ rls = true, extra = [] } = {}) {
  const base = join(homedir(), 'acp-scratch');
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, 'scratch-db-')));
  mkdirSync(join(dir, 'migrations'));
  writeFileSync(join(dir, 'migrations/001_t.sql'), MIGRATION(rls));
  for (const [name, text] of extra) writeFileSync(join(dir, 'migrations', name), text);
  // A linked node_modules whose real folder is named node_modules is read-only visible to the sandbox (runtimeReadRoots).
  symlinkSync(PG_MODULES, join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 't.cjs'), SCRIPT(join(PG_MODULES, 'pg')));
  return dir;
}
const tmpRootOf = () => realpathSync(mkdtempSync('/tmp/qvs-'));
const scratchIn = (tmpRoot) => readdirSync(tmpRoot).filter((n) => n.startsWith('qv-scratch-pg-'));
const run = (dir, tmpRoot, args) => rt.runScratchDbTest({
  root: dir, testCmd: [process.execPath, join(dir, 't.cjs'), ...args], migrationsDir: join(dir, 'migrations'), binary: SANDBOX, tmpRoot,
});
const postgresOn = (data) => {
  try { return execFileSync('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' }).split('\n').some((l) => l.includes('postgres') && l.includes(`-D ${data}`)); } catch { return false; }
};
const clean = (...paths) => { for (const p of paths) if (p) rmSync(p, { recursive: true, force: true }); };

test('P19: the green isolation test passes as scratch_app (A sees its row, B sees 0 of A\'s)', { skip }, async () => {
  const dir = fixture(); const tmp = tmpRootOf();
  try {
    const r = await run(dir, tmp, ['iso']);
    assert.equal(r.status, 'passed', `${r.why}\n${r.tail}`);
    assert.equal(r.exitCode, 0);
    assert.deepEqual(scratchIn(tmp), [], 'the scratch folder is removed in finally');
  } finally { clean(dir, tmp); }
});

test('sabotage: without ENABLE ROW LEVEL SECURITY the isolation test is failed (red)', { skip }, async () => {
  const dir = fixture({ rls: false }); const tmp = tmpRootOf();
  try {
    const r = await run(dir, tmp, ['iso']);
    assert.equal(r.status, 'failed', `${r.why}\n${r.tail}`);
    assert.match(r.tail, /not ok - tenant B sees 0 of A rows/);
  } finally { clean(dir, tmp); }
});

test('P15 / P15a / P15b / P13a: no program, no superuser or owner login, no server files, no PGDATA, no TCP from the test', { skip }, async () => {
  const dir = fixture(); const tmp = tmpRootOf();
  const x = join(dir, 'X_copy');
  try {
    const r = await run(dir, tmp, ['escape', x]);
    assert.equal(r.status, 'passed', `${r.why}\n${r.tail}`);
    for (const line of ['COPY TO PROGRAM is refused', 'qv_setup cannot log in to app', 'scratch_owner cannot log in', 'pg_read_file is refused', 'PGDATA pg_hba.conf is unreadable']) {
      assert.match(r.tail, new RegExp(`^ok - ${line}$`, 'm'));
    }
    assert.equal(existsSync(x), false, 'COPY TO PROGRAM left no file');
  } finally { clean(dir, tmp); }
});

test('P13a-inside: with tmpRoot inside the project (an allow_write root) the test still cannot read or list the scratch folder', { skip }, async () => {
  const dir = fixture();
  const tmp = join(dir, 't'); // short: the socket path must stay under the macOS limit
  mkdirSync(tmp);
  const pathFile = join(dir, 'pgdata-path.txt');
  // The host (not the sandboxed test) finds the scratch folder: poll tmpRoot while the run goes, then hand the test
  // the absolute PGDATA path through <root>/pgdata-path.txt (written whole, then renamed into place).
  let found = null;
  let stop = false;
  const poll = (async () => {
    while (!stop && !found) {
      const names = scratchIn(tmp);
      if (names.length) {
        found = join(tmp, names[0]);
        writeFileSync(`${pathFile}.part`, join(found, 'data'));
        renameSync(`${pathFile}.part`, pathFile);
      } else await new Promise((r) => setTimeout(r, 20));
    }
  })();
  try {
    let r;
    try { r = await run(dir, tmp, ['inside', pathFile]); } finally { stop = true; await poll; }
    assert.ok(found, 'the host saw the qv-scratch-pg-* folder appear under tmpRoot');
    assert.doesNotMatch(r.tail, /READ_OK/, 'the test read <PGDATA>/pg_hba.conf: the scratch folder is not denied');
    assert.doesNotMatch(r.tail, /LIST_OK/, 'the test listed the scratch folder: it is not denied');
    assert.equal(r.status, 'passed', `${r.why}\n${r.tail}`);
    for (const line of ['PGDATA pg_hba.conf inside the project is unreadable', 'the scratch folder inside the project is unlistable']) {
      assert.match(r.tail, new RegExp(`^ok - ${line}$`, 'm'));
    }
    assert.deepEqual(scratchIn(tmp), [], 'the scratch folder is removed in finally');
  } finally { clean(tmp, dir); }
});

test('P15b: a migration granting pg_read_server_files to scratch_app is could_not_run', { skip }, async () => {
  const dir = fixture({ extra: [['002_grant.sql', 'GRANT pg_read_server_files TO scratch_app;\n']] }); const tmp = tmpRootOf();
  try {
    const r = await run(dir, tmp, ['iso']);
    assert.equal(r.status, 'could_not_run');
    assert.match(r.why, /migration 002_grant\.sql failed/);
    assert.equal(r.tail, '', 'the test did not run');
    assert.deepEqual(scratchIn(tmp), []);
  } finally { clean(dir, tmp); }
});

test('P18: a migration holding \\! touch X is could_not_run and leaves no X', { skip }, async () => {
  const dir = fixture(); const tmp = tmpRootOf();
  const x = join(dir, 'X_bang');
  writeFileSync(join(dir, 'migrations/002_bang.sql'), `\\! touch ${x}\n`);
  try {
    const r = await run(dir, tmp, ['iso']);
    assert.equal(r.status, 'could_not_run');
    assert.match(r.why, /migration 002_bang\.sql failed/);
    assert.equal(existsSync(x), false);
    assert.deepEqual(scratchIn(tmp), []);
  } finally { clean(dir, tmp); }
});

test('P14: after a SIGKILL mid-run the next call\'s sweep leaves no folder and no postgres on that data folder', { skip }, async () => {
  const dir = fixture(); const tmp = tmpRootOf();
  const started = join(dir, 'started.txt');
  let data = null;
  let child = null;
  try {
    const code = `const rt = await import(${JSON.stringify(pathToFileURL(RUNTIME).href)});
await rt.runScratchDbTest({ root: ${JSON.stringify(dir)}, migrationsDir: ${JSON.stringify(join(dir, 'migrations'))}, binary: ${JSON.stringify(SANDBOX)}, tmpRoot: ${JSON.stringify(tmp)},
  testCmd: [${JSON.stringify(process.execPath)}, '-e', "require('fs').writeFileSync('started.txt', '1'); setTimeout(() => {}, 20000)"] });`;
    child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
    const exited = new Promise((r) => child.on('exit', r));
    const until = Date.now() + 90_000;
    while (!existsSync(started) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    assert.ok(existsSync(started), 'the child reached the test command');
    const mine = scratchIn(tmp).filter((n) => n.startsWith(`qv-scratch-pg-${child.pid}-`));
    assert.equal(mine.length, 1);
    data = join(tmp, mine[0], 'data');
    assert.ok(postgresOn(data), 'the scratch postgres runs mid-run');
    child.kill('SIGKILL');
    await exited;
    assert.ok(existsSync(data) && postgresOn(data), 'the kill left the folder and its postgres behind');
    const r = await run(dir, tmp, ['iso']);
    assert.equal(r.status, 'passed', `${r.why}\n${r.tail}`);
    assert.deepEqual(scratchIn(tmp), [], 'the sweep removed the dead run\'s folder');
    assert.equal(postgresOn(data), false, 'no postgres on that data folder');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (data && existsSync(data)) { try { execFileSync(join(PG_BIN, 'pg_ctl'), ['stop', '-m', 'immediate', '-D', data], { stdio: 'ignore' }); } catch { /* not running */ } }
    clean(dir, tmp);
  }
});
