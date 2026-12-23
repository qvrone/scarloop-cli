// db.scratch_test as a gated coding tool.
//   (a) a refused command line is refused before anything runs (no runner is even looked up);
//   (b) a passing run is confirmed, its proof is sha256("exit:0\n" + output), and the harness's read-back (commandSeen) accepts it;
//   (c) observedEvents yields a `command` event for it with test: true and scratch: 'passed';
//   (d) P16: a migration syntax error is scratch: 'could_not_run', and that event never counts as a failing test (exit null).
// (a) and the pure halves of (c)/(d) need only dist/runtime.mjs; the real runs need native Postgres 14, the sandbox runner
// (SCARLOOP_SANDBOX_BIN or a built crates/scarloop-sandbox) and the pg driver, and are skipped with the reason otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { commandSeen } from '../src/harness.mjs';
import { observedEvents } from '../src/steps-observe.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const PG_BIN = '/opt/homebrew/opt/postgresql@14/bin';
const RUNTIME = join(here, '../dist/runtime.mjs');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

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

const noRuntime = !existsSync(RUNTIME) ? 'dist/runtime.mjs is not built (npm run build)' : false;
const rt = noRuntime ? null : await import(pathToFileURL(RUNTIME).href);
const noTools = noRuntime || (typeof rt.codingTools !== 'function' ? 'dist/runtime.mjs does not export codingTools' : false);
const SANDBOX = findSandbox();
const PG_MODULES = findPgModules();
const skipReal = noTools ? noTools
  : process.platform !== 'darwin' ? 'the scratch database is macOS only'
  : !['initdb', 'pg_ctl', 'postgres'].every((b) => existsSync(join(PG_BIN, b))) ? `native Postgres 14 is not at ${PG_BIN}`
  : !SANDBOX ? 'the scarloop-sandbox runner binary is not built (set SCARLOOP_SANDBOX_BIN or build crates/scarloop-sandbox)'
  : !PG_MODULES ? 'the pg driver is not installed'
  : false;
if (noTools) console.log(`# scratch-db-tool tests skipped: ${noTools}`);
else if (skipReal) console.log(`# scratch-db-tool real runs skipped: ${skipReal}`);

/** The db.scratch_test definition from the real tool list, with the root and runner seams the harness passes. */
function toolFor(root, runner = () => null) {
  const t = rt.codingTools(() => root, runner, undefined, undefined, null, { scratchDb: true }).find((d) => d.name === 'db.scratch_test');
  assert.ok(t, 'codingTools registers db.scratch_test with { scratchDb: true } (rebuild dist/runtime.mjs after changing runtime/coding-tools.ts)');
  return t;
}

test('the default coding tool list does not offer db.scratch_test and keeps its size (MAX_VISIBLE_TOOLS)', { skip: noTools }, () => {
  const plain = rt.codingTools(() => tmpdir()).map((d) => d.name);
  const withDb = rt.codingTools(() => tmpdir(), () => null, undefined, undefined, null, { scratchDb: true }).map((d) => d.name);
  assert.equal(plain.includes('db.scratch_test'), false, 'db.scratch_test is offered only on request');
  assert.equal(withDb.includes('db.scratch_test'), true);
  assert.equal(withDb.length, plain.length + 1, 'the option adds exactly one tool');
  assert.deepEqual(withDb.slice(0, plain.length), plain, 'without the option the list is the same tools in the same order');
  assert.deepEqual(plain, ['file.read', 'file.list', 'file.search', 'file.write', 'file.edit', 'file.patch', 'shell.run'],
    'the default list is the 7 coding tools it was before U2b');
});

/** The steps reasoner's bundle, reduced to what observedEvents calls. */
const STEPS = {
  classifyPath: () => 'source',
  isRepoTestRun: () => false,
  looksLikeTestRun: () => false,
  commandTail: (s) => String(s).split('\n').slice(-40).join('\n'),
};
const NO_GIT = () => ({ ignored: new Set(), tracked: new Set() });

/** A proven tool result -> the signed line's record (VERIFIED, read-back = the proof's digest) -> the harness's toolCalls entry -> events. */
function eventsFor(value, label = 'node t.cjs iso') {
  assert.equal(value.verification?.status, 'confirmed');
  const rec = { tool: 'db.scratch_test', state: 'VERIFIED', readbackDigest: value.verification.proof.replace(/^sha256:/, '') };
  const seen = commandSeen(rec, { outcome: 'success', value });
  assert.ok(seen, 'commandSeen accepts the proof (sha256 of "exit:N\\n" + output)');
  const call = { tool: rec.tool, state: rec.state, readbackDigest: rec.readbackDigest, ...seen };
  const { events, aligned } = observedEvents({ seen: [{ tool: 'db.scratch_test', state: 'VERIFIED', label, changed: [] }], calls: [call], folder: tmpdir(), steps: STEPS, cfg: {}, facts: NO_GIT });
  assert.equal(aligned, true);
  return { seen, events };
}

const clean = (...paths) => { for (const p of paths) if (p) rmSync(p, { recursive: true, force: true }); };

test('(a) a refused command line (curl) is refused at the gate and in the handler, before any runner is looked up', { skip: noTools }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qv-sdt-a-')));
  mkdirSync(join(dir, 'migrations'));
  let looked = 0;
  try {
    const t = toolFor(dir, () => { looked += 1; return '/nonexistent/scarloop-sandbox'; });
    const parsed = t.argsSchema.safeParse({ command: 'curl x' });
    assert.equal(parsed.success, false);
    assert.match(parsed.error.issues.map((i) => i.message).join('\n'), /^refused: /m);
    await assert.rejects(() => t.handler({ args: { command: 'curl x' } }), /COMMAND_REFUSED/);
    assert.equal(looked, 0, 'nothing ran: the runner was never even looked up');
  } finally { clean(dir); }
});

test('(c) pure: a proven passing db.scratch_test is a command event with test: true and scratch: passed', () => {
  const output = 'ok - tenant A sees its own row\nok - tenant B sees 0 of A rows\n# tests 2\n# pass 2\n# fail 0';
  const value = { ran: true, exitCode: 0, output, filesChanged: { created: [], modified: [], deleted: [] }, scratch: { status: 'passed', why: 'all passed' },
    verification: { status: 'confirmed', proof: 'sha256:' + sha256(`exit:0\n${output}`) } };
  const { events } = eventsFor(value);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'command');
  assert.equal(events[0].exit, 0);
  assert.equal(events[0].test, true);
  assert.equal(events[0].scratch, 'passed');
});

test('(d) pure P16: could_not_run is never red, even when the test printed an exit code', () => {
  for (const exitCode of [null, 1]) {
    const output = 'migration 002_bad.sql failed: syntax error at or near "TABLEE"';
    const value = { ran: true, exitCode, output, filesChanged: { created: [], modified: [], deleted: [] }, scratch: { status: 'could_not_run', why: output },
      verification: { status: 'confirmed', proof: 'sha256:' + sha256(`exit:${exitCode}\n${output}`) } };
    const { events } = eventsFor(value);
    assert.equal(events[0].kind, 'command');
    assert.equal(events[0].test, true);
    assert.equal(events[0].scratch, 'could_not_run');
    assert.equal(events[0].exit, null, `could_not_run (exit ${exitCode}) carries no exit code, so no check reads it as a failing test`);
  }
});

test('(d) pure: a scratch status on an unproven call is never trusted', () => {
  const output = 'x';
  const value = { ran: true, exitCode: 1, output, scratch: { status: 'failed', why: '' }, verification: { status: 'confirmed', proof: 'sha256:' + sha256(`exit:1\n${output}`) } };
  const rec = { tool: 'db.scratch_test', state: 'VERIFIED', readbackDigest: sha256('something else') };
  assert.equal(commandSeen(rec, { outcome: 'success', value }), null, 'a read-back digest that is not the proof shows nothing');
});

// ---- the real runs: native Postgres 14 and the Rust sandbox, through the tool's own handler

const MIGRATION = [
  'CREATE TABLE notes(tenant text, body text);',
  'ALTER TABLE notes ENABLE ROW LEVEL SECURITY;',
  "CREATE POLICY notes_tenant ON notes USING (tenant = current_setting('app.tenant'));",
  '',
].join('\n');
const SCRIPT = (pgPath) => `'use strict';
const { Client } = require(${JSON.stringify(pgPath)});
const results = [];
async function check(name, fn) { let ok = false; try { ok = !!(await fn()); } catch { ok = false; } results.push(ok); console.log((ok ? 'ok - ' : 'not ok - ') + name); }
(async () => {
  const c = new Client({ connectionTimeoutMillis: 5000 }); c.on('error', () => {}); await c.connect();
  try {
    await c.query("SELECT set_config('app.tenant', 'A', false)");
    await c.query("INSERT INTO notes VALUES ('A', 'a1')");
    await check('tenant A sees its own row', async () => Number((await c.query('SELECT count(*)::int AS n FROM notes')).rows[0].n) === 1);
    await c.query("SELECT set_config('app.tenant', 'B', false)");
    await check('tenant B sees 0 of A rows', async () => Number((await c.query("SELECT count(*)::int AS n FROM notes WHERE tenant = 'A'")).rows[0].n) === 0);
  } finally { await c.end().catch(() => {}); }
  const fail = results.filter((r) => !r).length;
  console.log('# tests ' + results.length + '\\n# pass ' + (results.length - fail) + '\\n# fail ' + fail);
  process.exit(fail || !results.length ? 1 : 0);
})().catch(() => { console.log('# tests 1\\n# pass 0\\n# fail 1'); process.exit(1); });
`;
function fixture(extra = []) {
  const base = join(homedir(), 'acp-scratch');
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, 'scratch-db-tool-')));
  mkdirSync(join(dir, 'migrations'));
  writeFileSync(join(dir, 'migrations/001_t.sql'), MIGRATION);
  for (const [name, text] of extra) writeFileSync(join(dir, 'migrations', name), text);
  symlinkSync(PG_MODULES, join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 't.cjs'), SCRIPT(join(PG_MODULES, 'pg')));
  return dir;
}
const ARGS = { command: 'node', args: ['t.cjs'] };

test('(b) + (c) real: a passing run is confirmed, its proof is sha256("exit:0\\n"+output), and it is a passed test event', { skip: skipReal }, async () => {
  const dir = fixture();
  try {
    const t = toolFor(dir, () => SANDBOX);
    assert.equal(t.argsSchema.safeParse(ARGS).success, true, 'the gate lets the judged test command through');
    const v = await t.handler({ args: ARGS });
    assert.equal(v.scratch.status, 'passed', `${v.scratch.why}\n${v.output}`);
    assert.equal(v.exitCode, 0);
    assert.deepEqual(v.filesChanged, { created: [], modified: [], deleted: [] });
    assert.equal(v.verification.status, 'confirmed');
    assert.equal(v.verification.proof, 'sha256:' + sha256(`exit:0\n${v.output}`));
    const { seen, events } = eventsFor(v);
    assert.equal(seen.exitCode, 0);
    assert.equal(seen.scratch, 'passed');
    assert.equal(events[0].kind, 'command');
    assert.equal(events[0].test, true);
    assert.equal(events[0].scratch, 'passed');
    assert.equal(events[0].exit, 0);
  } finally { clean(dir); }
});

test('(d) real P16: a migration syntax error is could_not_run, and its event never counts as a failing test', { skip: skipReal }, async () => {
  const dir = fixture([['002_bad.sql', 'CREATE TABLEE broken (id int);\n']]);
  try {
    const t = toolFor(dir, () => SANDBOX);
    const v = await t.handler({ args: ARGS });
    assert.equal(v.scratch.status, 'could_not_run');
    assert.match(v.scratch.why, /migration 002_bad\.sql failed/);
    assert.equal(v.exitCode, null, 'the test never ran');
    assert.equal(v.verification.proof, 'sha256:' + sha256(`exit:null\n${v.output}`));
    const { events } = eventsFor(v);
    assert.equal(events[0].kind, 'command');
    assert.equal(events[0].test, true);
    assert.equal(events[0].scratch, 'could_not_run');
    assert.equal(events[0].exit, null, 'never red: no exit code to read as a failing test');
  } finally { clean(dir); }
});

test('A33 live pilot 2: db.scratch_test stays a committing write that never replays on its intent key (the guard runs the same test twice)', { skip: noTools }, () => {
  const t = rt.codingTools(() => tmpdir(), () => null, undefined, undefined, null, { scratchDb: true }).find((d) => d.name === 'db.scratch_test');
  assert.equal(t.riskClass, 'committing_write');
  assert.equal(t.replayOnIntentKey, false, 'a second identical run is a new observation, not a replay of a write');
});

