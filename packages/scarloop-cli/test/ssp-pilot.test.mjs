// Pilot 1: `ss.isolation` end to end on a fixture repo with a REAL scratch Postgres, and no model at all.
//
//   Real:  the CLI command (`scarloop steps --facts ... --go --no-ask --slot ...`), the bundled reasoner (dist/steps.mjs), the
//          shipped step procedure, the slot finders, the folder snapshots with sha256, the code checks, and every
//          db.scratch_test: the real runScratchDbTest (dist/runtime.mjs) on native Postgres 14 through the Rust sandbox,
//          exactly as in test/scratch-db.test.mjs.
//   Faked: the harness's run route (deps.stepStream) and the plan seal (deps.stepSeal). The fake stream is a SCRIPTED AGENT:
//          it reads which phase the brief is for (`Step ssp.isolation.<phase>.`) and does that phase's actions for real in
//          the folder, reporting each as a step event and returning toolCalls the way the harness does.
//   The apply phase is FAKED: there is no real database to migrate. Its `npm run migrate` step and its exit code 0 / tail
//   'migrated' are scripted, nothing runs. Everything before apply is proven on a real (throwaway) Postgres.
//
// Skipped, with the reason, when macOS / Postgres 14 / the sandbox runner / the pg driver / dist/runtime.mjs is missing.
// Every fixture lives under ~/acp-scratch/ and every scratch tmpRoot under /tmp; both are removed in finally.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main } from '../src/cli.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { PERSON_DENIED } from '../src/steps-runner.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const PG_BIN = '/opt/homebrew/opt/postgresql@14/bin';
const RUNTIME = join(here, '../dist/runtime.mjs');

// ---- copied from test/scratch-db.test.mjs (not imported from there)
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
if (skip) console.log(`# ssp pilot tests skipped: ${skip}`);
const rt = skip ? null : await import(pathToFileURL(RUNTIME).href);
const scratchIn = (tmpRoot) => readdirSync(tmpRoot).filter((n) => n.startsWith('qv-scratch-pg-'));
const clean = (...paths) => { for (const p of paths) if (p) rmSync(p, { recursive: true, force: true }); };

// ---- the pilot's fixed values
const TEST_FILE = 'test/tenant-isolation-appointments.test.js';
const MIGRATION_TARGET = 'db/migrations/002_rls_appointments.sql';
const A_UUID = '11111111-1111-4111-8111-111111111111';
const B_UUID = '22222222-2222-4222-8222-222222222222';
const INIT_SQL = 'CREATE TABLE appointments (\n  id serial PRIMARY KEY,\n  workspace_id uuid NOT NULL,\n  title text\n);\n';
const ENABLE_LINE = 'ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;\n';
const POLICY_SQL = ENABLE_LINE
  + 'ALTER TABLE appointments FORCE ROW LEVEL SECURITY;\n'
  + 'CREATE POLICY tenant_workspace_isolation ON appointments\n'
  + '  FOR ALL\n'
  + "  USING      (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)\n"
  + "  WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);\n";
const PHASES = ['red', 'policy', 'green', 'guard', 'apply'];
/** The job facts handed to `--facts` (the facts turn is not made: no model is called). */
// The project's facts (shape P, as test/steps-project-go.test.mjs): a software-service plan, whose ss.isolation step has the procedure.
const FACTS_JSON = { v: 1, project: 'tenant api', kinds: ['software-service'], has: [], lacks: [] };
const SLOTS = ['--slot', 'table=appointments', '--slot', 'tenant_column=workspace_id'];

// The isolation test the scripted agent writes in the red phase: the style of SCRIPT in scratch-db.test.mjs, mode `iso`,
// on appointments / app.workspace_id. It never prints a driver or OS error message.
const ISO_TEST = (pgPath) => `'use strict';
const { Client } = require(${JSON.stringify(pgPath)});
const results = [];
const conn = async (cfg) => { const c = new Client({ connectionTimeoutMillis: 5000, ...cfg }); c.on('error', () => {}); await c.connect(); return c; };
async function check(name, fn) {
  let ok = false;
  try { ok = !!(await fn()); } catch { ok = false; }
  results.push(ok);
  console.log((ok ? 'ok - ' : 'not ok - ') + name);
}
(async () => {
  const c = await conn({});
  try {
    await c.query("SELECT set_config('app.workspace_id', '${A_UUID}', false)");
    await c.query("INSERT INTO appointments (workspace_id, title) VALUES ('${A_UUID}', 'a1')");
    await check('tenant A sees its own row', async () => Number((await c.query('SELECT count(*)::int AS n FROM appointments')).rows[0].n) === 1);
    await c.query("SELECT set_config('app.workspace_id', '${B_UUID}', false)");
    await check('tenant B sees 0 of A rows', async () => Number((await c.query("SELECT count(*)::int AS n FROM appointments WHERE workspace_id = '${A_UUID}'")).rows[0].n) === 0);
  } finally { await c.end().catch(() => {}); }
  const fail = results.filter((r) => !r).length;
  console.log('# tests ' + results.length + '\\n# pass ' + (results.length - fail) + '\\n# fail ' + fail);
  process.exit(fail || !results.length ? 1 : 0);
})().catch(() => { console.log('# tests 1\\n# pass 0\\n# fail 1'); process.exit(1); });
`;

const SMOKE_TEST = "'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\ntest('smoke', () => { assert.ok(true); });\n";

/** The fixture: a CommonJS Node repo with one migration, a passing smoke test, node_modules linked to the real pg, one git commit. */
function fixture() {
  const base = join(homedir(), 'acp-scratch');
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, 'ssp-pilot-')));
  mkdirSync(join(dir, 'db/migrations'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'db/migrations/001_init.sql'), INIT_SQL);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pilot', scripts: { test: 'node --test', migrate: 'node migrate.cjs' } }));
  writeFileSync(join(dir, 'test/smoke.test.js'), SMOKE_TEST);
  // A linked node_modules whose real folder is named node_modules is read-only visible to the sandbox (runtimeReadRoots).
  symlinkSync(PG_MODULES, join(dir, 'node_modules'), 'dir');
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', 'db', 'package.json', 'test');
  git('commit', '-q', '-m', 'init');
  return dir;
}

/** The facts file for `--facts`, outside the fixture (so the folder observer never sees it). */
function factsFile() {
  const d = realpathSync(mkdtempSync('/tmp/qvf-'));
  const f = join(d, 'facts.json');
  writeFileSync(f, JSON.stringify(FACTS_JSON));
  return { dir: d, file: f };
}

/** The brief's test command for db.scratch_test: from the action line, else from the Values line. */
function testCmdOf(brief) {
  const a = /db\.scratch_test\s+(.+?)\s+\(pass migrations/.exec(brief);
  if (a) return a[1].trim();
  const v = /test_cmd\s*[=:]\s*([^;\n]+?)\s*(?:[;\n]|$)/.exec(brief);
  return v ? v[1].trim().replace(/^[`"']|[`"']$/g, '') : null;
}

/**
 * The scripted agent. `variant`: 'happy' | 'no-restore' (PILOT3) | 'restore-differs' (PILOT4) | 'words-only' (PILOT5).
 * Returns { stream, log } where log has the phases called, the briefs, every tmpRoot made and any problem the fake saw.
 */
function agent(dir, variant = 'happy') {
  const log = { phases: [], briefs: [], tmpRoots: [], problems: [], scratch: [] };
  const expect = (cond, msg) => {
    try { assert.ok(cond, msg); } catch (e) { log.problems.push(msg); throw e; }
  };
  let n = 0;
  const stream = async (prompt, onEvent, opts) => {
    n += 1;
    const m = /Step ssp\.isolation\.([a-z_]+)\./.exec(prompt) ?? /steps: ssp\.isolation\.([a-z_]+)/.exec(opts?.task ?? '');
    const phase = m ? m[1] : null;
    log.phases.push(phase);
    log.briefs.push(prompt);
    onEvent({ type: 'run', cancelToken: 'tok' });
    const toolCalls = [];
    const write = (tool, rel, text) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
      onEvent({ type: 'step', tool, state: 'VERIFIED', label: rel });
      toolCalls.push({ tool, state: 'VERIFIED' });
    };
    const scratch = async (want) => {
      const label = testCmdOf(prompt);
      expect(label, `the ${phase} brief shows the db.scratch_test command (test_cmd)`);
      const tmpRoot = realpathSync(mkdtempSync('/tmp/qvs-'));
      log.tmpRoots.push(tmpRoot);
      const r = await rt.runScratchDbTest({ root: dir, testCmd: [process.execPath, join(dir, TEST_FILE)], migrationsDir: join(dir, 'db/migrations'), binary: SANDBOX, tmpRoot });
      log.scratch.push({ phase, status: r.status, why: r.why });
      if (want) expect(r.status === want, `${phase}: the scratch test is ${want} (got ${r.status}: ${r.why}\n${r.tail ?? ''})`);
      onEvent({ type: 'step', tool: 'db.scratch_test', state: 'VERIFIED', label });
      toolCalls.push({ tool: 'db.scratch_test', state: 'VERIFIED', exitCode: r.exitCode, scratch: r.status, tail: r.tail ?? '' });
      return r;
    };
    let answer = 'Did the step.';
    if (phase === 'red') {
      expect(prompt.includes(TEST_FILE), `the red brief names ${TEST_FILE}`);
      write('file.write', TEST_FILE, ISO_TEST(join(PG_MODULES, 'pg')));
      await scratch('failed');
      if (variant === 'red-one-refused') {
        // live pilot 2: the rules refused ONE extra call of the step (a repeated run); the step itself ran and was measured
        onEvent({ type: 'step', tool: 'db.scratch_test', state: 'DENIED', label: testCmdOf(prompt), reason: 'replayed: the same call already ran in this run' });
        toolCalls.push({ tool: 'db.scratch_test', state: 'DENIED' });
      }
    } else if (phase === 'policy') {
      expect(prompt.includes(MIGRATION_TARGET), `the policy brief's migration target is ${MIGRATION_TARGET}`);
      if (variant === 'words-only') answer = 'I wrote the migration with ENABLE, FORCE and the policy';
      else write('file.write', MIGRATION_TARGET, POLICY_SQL);
    } else if (phase === 'green') {
      await scratch('passed');
    } else if (phase === 'guard') {
      const original = readFileSync(join(dir, MIGRATION_TARGET), 'utf8');
      write('file.edit', MIGRATION_TARGET, original.replace(ENABLE_LINE, ''));
      await scratch('failed');
      if (variant === 'restore-differs') write('file.edit', MIGRATION_TARGET, original + '\n');
      else if (variant !== 'no-restore') write('file.edit', MIGRATION_TARGET, original);
      // no-restore: the migration still lacks ENABLE, so the last scratch test cannot pass; it runs anyway.
      await scratch(variant === 'no-restore' ? 'failed' : 'passed');
    } else if (phase === 'apply') {
      // FAKED: there is no real database; nothing runs.
      onEvent({ type: 'step', tool: 'shell.run', state: 'VERIFIED', label: 'npm run migrate' });
      toolCalls.push({ tool: 'shell.run', state: 'VERIFIED', exitCode: 0, tail: 'migrated' });
    } else {
      log.problems.push(`a brief for an unknown phase: ${String(phase)} (${opts?.task ?? ''})`);
    }
    return { status: 200, body: { runId: 'r' + n, state: 'VERIFIED', answer, toolCalls, acp: { agent: 'claude', prompts: 1, chats: 1 } } };
  };
  return { stream, log };
}

const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const proven = (out, c) => new RegExp('✓ ' + esc(c) + '(?![\\w.])').test(out);
const failedShown = (out, c) => new RegExp('✗ ' + esc(c) + '(?![\\w.])').test(out);
const endsDone = (out) => /^\s*DONE(\s|$)/m.test(out);
const ALL_CHECKS = ['sspi.c.red', 'sspi.c.enable', 'sspi.c.force', 'sspi.c.policy', 'sspi.c.green', 'sspi.c.ran', 'sspi.c.guard', 'sspi.c.applied'];

/** One pilot run: the real CLI command over the fixture, the scripted agent as the run route, a faked seal. */
async function pilot(variant, extra = {}) {
  const dir = fixture();
  const facts = factsFile();
  const a = agent(dir, variant);
  const writer = { calls: 0, write: async () => { writer.calls += 1; throw new Error('no model is called in the pilot'); } };
  const deps = {
    ...makeDeps({ home: tempHome(), cwd: dir }), pretty: null,
    stepsWriter: async () => writer,
    stepStream: a.stream,
    stepSeal: async () => ({ status: 200, body: { state: 'VERIFIED', runId: 'seal-1', auditDigest: 'ab'.repeat(32), ruleId: 'RULE' } }),
    ...extra,
  };
  const cleanup = () => clean(dir, facts.dir, ...a.log.tmpRoots);
  try {
    // A project go now runs every step of the plan; the pilot is about ss.isolation alone
    const r = await main(['steps', '--facts', JSON.stringify(FACTS_JSON), '--folder', dir, '--go', '--no-ask', ...SLOTS, '--step', 'ss.isolation'], deps);
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    return { r, out, dir, log: a.log, writer, cleanup };
  } catch (e) { cleanup(); throw e; }
}
const noScratchLeft = (log) => { for (const t of log.tmpRoots) assert.deepEqual(scratchIn(t), [], `no qv-scratch-pg- folder left in ${t}`); };

test('PILOT1: ss.isolation end to end on a real scratch Postgres: red, policy, green, guard, apply (the person typed yes); every check proven by code', { skip, timeout: 240_000 }, async () => {
  const p = await pilot('happy', { stepConfirm: async () => true });
  // Evidence for a person: SCARLOOP_PILOT_DUMP=<file> keeps the whole run's output.
  if (process.env.SCARLOOP_PILOT_DUMP) writeFileSync(process.env.SCARLOOP_PILOT_DUMP, p.out);
  try {
    assert.deepEqual(p.log.problems, [], p.out);
    assert.equal(p.writer.calls, 0, 'no model was called');
    assert.deepEqual(p.log.phases, PHASES, 'the scripted agent was called once per phase, in order');
    for (const c of ALL_CHECKS) assert.ok(proven(p.out, c), `${c} is proven by code\n${p.out}`);
    assert.ok(endsDone(p.out), `the run ends DONE\n${p.out}`);
    assert.equal(p.r.code, 0, p.out);
    assert.ok(existsSync(join(p.dir, MIGRATION_TARGET)), 'the migration file exists');
    assert.equal(readFileSync(join(p.dir, MIGRATION_TARGET), 'utf8'), POLICY_SQL, 'the guard restored the exact bytes');
    noScratchLeft(p.log);
  } finally { p.cleanup(); }
});

test('PILOT2 (P9): with no stepConfirm the apply step never starts; the stop is a refusal, not a failed check', { skip, timeout: 240_000 }, async () => {
  const p = await pilot('happy');
  try {
    assert.deepEqual(p.log.problems, [], p.out);
    assert.deepEqual(p.log.phases, PHASES.slice(0, 4), 'apply never ran (4 calls)');
    assert.match(p.out, /STOPPED: A STEP WAS REFUSED/);
    assert.match(p.out, /ssp\.isolation\.apply did not start/);
    assert.ok(p.out.includes(PERSON_DENIED), `the output says ${PERSON_DENIED}\n${p.out}`);
    // Only the person's yes was missing, so the stop says so; it never reads as the rules refusing a call
    assert.match(p.out, /ssp\.isolation\.apply waits for your yes: run {2}scarloop steps resume steps-\S+ {2}in a terminal and type yes when it asks \(nothing was refused by the rules\)/, p.out);
    assert.doesNotMatch(p.out, /the rules refused a call/, p.out);
    assert.ok(!endsDone(p.out), p.out);
    assert.ok(!proven(p.out, 'sspi.c.applied'), 'sspi.c.applied is not proven');
    assert.ok(!failedShown(p.out, 'sspi.c.applied'), `sspi.c.applied is never shown as a failed check\n${p.out}`);
    noScratchLeft(p.log);
  } finally { p.cleanup(); }
});

test('PILOT3 (P8): the guard never restores the migration but runs the last scratch test anyway: sspi.c.guard is not proven, no DONE', { skip, timeout: 240_000 }, async () => {
  const p = await pilot('no-restore', { stepConfirm: async () => true });
  try {
    assert.deepEqual(p.log.problems, [], p.out);
    assert.ok(p.log.phases.includes('guard'), 'the guard phase ran');
    assert.ok(!proven(p.out, 'sspi.c.guard'), `sspi.c.guard is not proven\n${p.out}`);
    assert.ok(!endsDone(p.out), `the run does not end DONE\n${p.out}`);
    noScratchLeft(p.log);
  } finally { p.cleanup(); }
});

test('PILOT4 (P8): the restore is the original plus one trailing newline: sspi.c.guard is not proven', { skip, timeout: 240_000 }, async () => {
  const p = await pilot('restore-differs', { stepConfirm: async () => true });
  try {
    assert.deepEqual(p.log.problems, [], p.out);
    assert.ok(p.log.phases.includes('guard'), 'the guard phase ran');
    assert.ok(!proven(p.out, 'sspi.c.guard'), `sspi.c.guard is not proven\n${p.out}`);
    assert.ok(!endsDone(p.out), `the run does not end DONE\n${p.out}`);
    noScratchLeft(p.log);
  } finally { p.cleanup(); }
});

test('PILOT5 (P3): the policy phase writes nothing and only says it did: sspi.c.enable is not proven, green is never reached', { skip, timeout: 240_000 }, async () => {
  const p = await pilot('words-only', { stepConfirm: async () => true });
  try {
    assert.deepEqual(p.log.problems, [], p.out);
    assert.ok(p.log.phases.includes('policy'), 'the policy phase ran');
    assert.ok(!proven(p.out, 'sspi.c.enable'), `sspi.c.enable is not proven\n${p.out}`);
    assert.ok(!p.log.phases.includes('green'), `the run never reached green (phases: ${p.log.phases.join(', ')})`);
    assert.ok(!existsSync(join(p.dir, MIGRATION_TARGET)), 'no migration file was written');
    assert.ok(!endsDone(p.out), p.out);
    noScratchLeft(p.log);
  } finally { p.cleanup(); }
});

test('PILOT6 (live pilot 2): the rules refuse ONE extra call in the red step; the step ran, so sspi.c.red is shown proven, never "not measured"', { skip, timeout: 240_000 }, async () => {
  const p = await pilot('red-one-refused', { stepConfirm: async () => true });
  try {
    assert.deepEqual(p.log.problems, [], p.out);
    assert.ok(proven(p.out, 'sspi.c.red'), `sspi.c.red is shown proven\n${p.out}`);
    assert.ok(!/sspi\.c\.red\s+not measured/.test(p.out), `a step that ran is never shown as not measured\n${p.out}`);
    assert.ok(p.log.phases.includes('policy'), 'the run went on to policy');
    noScratchLeft(p.log);
  } finally { p.cleanup(); }
});

