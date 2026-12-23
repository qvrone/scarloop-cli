// `scarloop steps --facts <project> --go` runs EVERY step of the project plan (U7 replaces P12's "exactly one job"): a
// step with a sourced step procedure runs it, only once its slots are filled by code or typed by the person (P4;
// otherwise that step is skipped), never a step that needs the person's yes without it (P9); every other step is one
// normal run whose checks stay the person's to confirm (PGO6-PGO9); `--step <id>` runs only those steps. The harness
// offers db.scratch_test only to a run that asks (PGO4). Real: the CLI command, the bundled reasoner (dist/steps.mjs),
// the shipped step procedures, the slot finders over a fixture folder, a real harness for PGO4. Faked: the harness's
// run route (a recording stream that does nothing) and the plan seal. No model is called. Headless.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../src/cli.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { makeExecutor, PERSON_DENIED } from '../src/steps-runner.mjs';
import { styler } from '../src/ui.mjs';
import { doorSetup } from './front-helpers.mjs';

const FACTS = '{"v":1,"project":"tenant api","kinds":["software-service"],"has":[],"lacks":[]}';
const INIT_SQL = 'CREATE TABLE appointments (\n  id uuid PRIMARY KEY,\n  workspace_id uuid NOT NULL,\n  starts_at timestamp\n);\nCREATE TABLE notes (id int);\n';

/** The SLOT1 folder (test/step-slots.test.mjs): one migration with two tables, test and migrate scripts, one test file. */
function slotFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'steps-project-'));
  const files = {
    'db/migrations/001_init.sql': INIT_SQL,
    'package.json': JSON.stringify({ name: 'tenant-api', type: 'module', scripts: { test: 'node --test', migrate: 'node migrate.mjs' } }),
    'test/a.test.mjs': "import test from 'node:test';\ntest('a', () => {});\n",
  };
  for (const [n, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), t); }
  return dir;
}

/** The harness's run route as a recorder: every phase finishes with no calls (nothing is changed in the folder). */
function recorder() {
  const calls = [];
  const stream = async (prompt, onEvent, opts) => {
    calls.push({ prompt, opts });
    onEvent({ type: 'run', cancelToken: 'tok-' + calls.length });
    return { status: 200, body: { runId: 'r' + calls.length, state: 'VERIFIED', answer: 'Did the step.', toolCalls: [], acp: { agent: 'claude', prompts: 1, chats: 1 } } };
  };
  return { calls, stream };
}
const depsFor = (dir, rec) => ({
  ...makeDeps({ home: tempHome(), cwd: dir }), pretty: null, planBlocks: false, stepStream: rec.stream,
  stepSeal: async () => ({ status: 200, body: { state: 'VERIFIED', runId: 'seal-1', auditDigest: 'ab'.repeat(32), ruleId: 'RULE' } }),
});
const goProject = (dir, rec, extra = []) => main(['steps', '--facts', FACTS, '--folder', dir, '--go', '--no-ask', ...extra], depsFor(dir, rec));
const SLOTS = ['--slot', 'table=appointments', '--slot', 'tenant_column=workspace_id'];

test('PGO1: --step ss.isolation runs only its sourced procedure ssp-isolation; no other ss. step is briefed', async () => {
  const dir = slotFixture();
  const rec = recorder();
  const r = await goProject(dir, rec, [...SLOTS, '--step', 'ss.isolation']);
  const lines = r.stdout.split('\n');
  const runs = lines.filter((l) => /runs its sourced procedure/.test(l));
  assert.equal(runs.length, 1, r.stdout.slice(0, 2000));
  assert.match(runs[0], /^\s+ss\.isolation: runs its sourced procedure ssp-isolation \(code checks each action\)/);
  assert.ok(rec.calls.length >= 1, 'the job started: ' + r.stdout.slice(-1500));
  assert.match(rec.calls[0].opts.task, /^steps: ssp\.isolation\.red /, 'the first run is the first phase of the procedure');
  assert.match(rec.calls[0].prompt, /Step ssp\.isolation\.red:/);
  assert.match(rec.calls[0].prompt, /How \(/, 'the brief has the How block');
  assert.match(rec.calls[0].prompt, /test_file=test\/tenant-isolation-appointments\.test\.mjs \(code: next to the other tests\)/,
    'the slot value code found (named after the table the person typed) reaches the brief, with where it came from');
  assert.equal(rec.calls[0].opts.scratchDb, true, 'the procedure runs db.scratch_test, so its runs ask for it');
  for (const c of rec.calls) {
    assert.match(c.opts.task, /^steps: ssp\.isolation\./, 'only phases of the one procedure run');
    for (const m of c.prompt.matchAll(/\bss\.[a-z0-9_]+/g)) assert.equal(m[0], 'ss.isolation', 'no brief names another ss. step');
  }
});

test('PGO2 (P4): with no --slot the step does not start: ASK table with the tables code found, and the harness is never asked to run', async () => {
  const dir = slotFixture();
  const rec = recorder();
  // --step keeps this about the procedure step alone (without it the plain steps of the plan would run)
  const only = ['--step', 'ss.isolation'];
  const r = await goProject(dir, rec, only);
  assert.match(r.stdout, /ASK table: pick one with --slot table=<value>/, r.stdout.slice(-1500));
  assert.match(r.stdout, /- appointments {2}\(CREATE TABLE in db\/migrations\/001_init\.sql\)/);
  assert.match(r.stdout, /- notes {2}\(CREATE TABLE in db\/migrations\/001_init\.sql\)/);
  assert.equal(rec.calls.length, 0, 'stepStream was never called');
  const bad = await goProject(dir, rec, [...only, '--slot', 'table=Robert; DROP']);
  assert.match(bad.stdout, /refused: table: /);
  assert.equal(rec.calls.length, 0);
  const malformed = await goProject(dir, rec, [...only, '--slot', 'table']);
  assert.match(malformed.stderr, /--slot needs name=value/);
});

test('PGO3 (P9): a step with a person_yes row and no stepConfirm is denied (the run never starts); only exactly true starts it', async () => {
  const dir = slotFixture();
  const steps = await import('../dist/steps.mjs');
  const ks = steps.loadShippedStepProcedures();
  const yesText = steps.personYesOf(ks, 'ssp.isolation.apply');
  assert.match(yesText ?? '', /apply the migration to your real database/);
  const rec = recorder();
  const shown = [];
  const exec = (extra = {}) => makeExecutor({ deps: { scarloopHome: tempHome(), stepStream: rec.stream, ...extra }, folder: dir, steps,
    cfg: { testCmd: null, aliases: [], preexistingTests: false }, s: styler(false), emit: (l) => shown.push(...l), model: 'acp:claude',
    hold: { token: null, cancelled: false }, ks, scratchDb: true });
  const apply = { step: 'ssp.isolation.apply', brief: 'apply it', attempt: 1, turn: 1 };

  const none = await exec()(apply);
  assert.equal(none.denied, PERSON_DENIED);
  assert.match(none.denied, /denied by the person \(or no terminal\)/);
  assert.deepEqual([none.error, none.events, none.calls], [null, [], 0], 'the same shape as a step whose call was refused, not a harness fault');
  assert.equal(rec.calls.length, 0, 'stepStream was not called');
  assert.ok(shown.some((l) => /did not start/.test(l)));

  const asked = [];
  const notTrue = await exec({ stepConfirm: async (q) => { asked.push(q); return 'yes'; } })(apply);
  assert.equal(notTrue.denied, PERSON_DENIED, 'anything but exactly true is a no');
  assert.deepEqual(asked, [{ step: 'ssp.isolation.apply', text: yesText }], 'the person is asked with the procedure\'s own sentence');
  assert.equal(rec.calls.length, 0);

  const thrown = await exec({ stepConfirm: async () => { throw new Error('no terminal'); } })(apply);
  assert.equal(thrown.denied, PERSON_DENIED);
  assert.equal(rec.calls.length, 0);

  await exec({ stepConfirm: async () => true })(apply);
  assert.equal(rec.calls.length, 1, 'a typed yes starts the run');
  assert.equal(rec.calls[0].opts.scratchDb, true);

  let confirmCalls = 0;
  await exec({ stepConfirm: async () => { confirmCalls += 1; return false; } })({ step: 'ssp.isolation.red', brief: 'red', attempt: 1, turn: 1 });
  assert.equal(confirmCalls, 0, 'a step with no person_yes row asks nothing');
  assert.equal(rec.calls.length, 2, 'and runs');
});

test('PGO4: the harness offers db.scratch_test to a project run that asks for it (scratchDb: true), and not to one that does not', async (t) => {
  const seen = [];
  const c = await doorSetup({ frontDoor: 'off', deps: { offeredToolsProbe: (p) => seen.push(p) } });
  t.after(() => c.stop());
  const asks = await c.stream('list the files', { mode: 'auto', scratchDb: true });
  assert.equal(asks.status, 200, JSON.stringify(asks.body).slice(0, 300));
  const withIt = seen.at(-1);
  assert.ok(withIt, 'the probe saw the run');
  assert.ok(withIt.gatewayTools.includes('db.scratch_test'), 'registered for a project run');
  assert.ok(withIt.tools.includes('db.scratch_test'), 'offered when the run asks');
  const plain = await c.stream('list the files', { mode: 'auto' });
  assert.equal(plain.status, 200);
  const without = seen.at(-1);
  assert.notEqual(without, withIt);
  assert.ok(without.gatewayTools.includes('db.scratch_test'));
  assert.ok(!without.tools.includes('db.scratch_test'), 'not offered to a run that does not ask');
  for (const name of ['file.read', 'shell.run']) assert.ok(without.tools.includes(name), 'the coding tools are unchanged: ' + name);
});

test('PGO5: a step-procedure run saves stepProcedure in plan.json, and resume runs the step procedure (not the A7 job set)', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = slotFixture();
  const rec = recorder();
  const deps = depsFor(dir, rec);
  const first = await main(['steps', '--facts', FACTS, '--folder', dir, '--go', '--no-ask', ...SLOTS], deps);
  const base = join(deps.scarloopHome, 'data', 'steps');
  const runId = readdirSync(base).find((n) => n.startsWith('steps-'));
  assert.ok(runId, 'a run was saved');
  const plan = JSON.parse(readFileSync(join(base, runId, 'plan.json'), 'utf8'));
  assert.equal(plan.stepProcedure, true);
  assert.equal(plan.host.slots.table.value, 'appointments');
  const rec2 = recorder();
  const again = await main(['steps', 'resume', runId], { ...deps, stepStream: rec2.stream });
  // The fake run proves nothing, so the first run escalates at ssp.isolation.red's retry cap; resume must reload the
  // SAME step procedure from the ledger and stop at that same step.
  assert.match(first.stdout, /escalate p0\.r6\.escalate ssp\.isolation\.red/);
  assert.match(again.stdout, /escalate p0\.r6\.escalate ssp\.isolation\.red/, 'RESUME:\n' + again.stdout + again.stderr);
});

// ----: every step of the plan runs
const orderOf = (stdout) => {
  const m = /plan order: (.+?)(?: {3}\(running only|$)/m.exec(stdout);
  assert.ok(m, 'the output has the plan order line\n' + stdout.slice(0, 1500));
  return m[1].split(' -> ').map((x) => x.trim()).filter(Boolean);
};
const isProcCall = (c) => /^steps: ssp\./.test(c.opts.task);
const stepOfBrief = (c) => /^Step (\S+):/m.exec(c.prompt)?.[1] ?? null;

test('PGO6 (U7): with no --step every step runs: the procedure for ss.isolation, one plain run for every other ss. step, in plan order; the plan stops after the escalated procedure', async () => {
  const dir = slotFixture();
  const rec = recorder();
  const r = await goProject(dir, rec, SLOTS);
  const order = orderOf(r.stdout);
  const at = order.indexOf('ss.isolation');
  assert.ok(at >= 0, 'ss.isolation is a step of the plan: ' + order.join(', '));
  const before = order.slice(0, at);
  const after = order.slice(at + 1);
  // the plain steps before ss.isolation ran first, one call each, in plan order; then the procedure's first phase
  const firstProc = rec.calls.findIndex(isProcCall);
  assert.equal(firstProc, before.length, r.stdout.slice(-2500));
  assert.match(rec.calls[firstProc].opts.task, /^steps: ssp\.isolation\.red /, 'the procedure starts at its first phase');
  const plain = rec.calls.filter((c) => !isProcCall(c));
  assert.deepEqual(plain.map(stepOfBrief), before, 'one plain run per step before ss.isolation, in plan order');
  for (const c of plain) {
    assert.match(c.prompt, /Step ss\.[a-z0-9_]+:/);
    assert.match(c.prompt, /What done looks like/);
  }
  const howToLines = r.stdout.split('\n').filter((l) => /no sourced how-to yet; one normal run/.test(l));
  assert.equal(howToLines.length, before.length, 'one line per plain step that ran');
  assert.doesNotMatch(r.stdout, /no runner for this step/);
  // the fake stream proves nothing, so the procedure escalates at its retry cap: later steps never start
  if (after.length) {
    assert.match(r.stdout, /plan stopped at ss\.isolation: later steps did not start/);
    for (const p of after) {
      assert.ok(!rec.calls.some((c) => stepOfBrief(c) === p), p + ' did not start');
      assert.match(r.stdout, new RegExp('^\\s+' + p.replace(/\./g, '\\.') + ': did not run$', 'm'));
    }
  } else assert.doesNotMatch(r.stdout, /plan stopped at/);
  assert.match(r.stdout, /^\s+ss\.isolation: stopped \(/m);
  assert.notEqual(r.code, 0, 'a procedure that did not end done is not a clean exit');
});

test('PGO7 (U7): --step ss.access runs exactly one plain step, and the summary says it ran, to confirm', async () => {
  const dir = slotFixture();
  const rec = recorder();
  const r = await goProject(dir, rec, ['--step', 'ss.access']);
  assert.equal(rec.calls.length, 1, r.stdout.slice(-2000));
  assert.match(rec.calls[0].prompt, /Step ss\.access:/);
  assert.match(rec.calls[0].opts.task, /^steps: ss\.access /);
  assert.match(r.stdout, /^\s+ss\.access: ran, to confirm$/m);
  assert.match(r.stdout, /not proven by code: this step has no sourced how-to yet; its checks stay yours to confirm/);
  assert.match(r.stdout, /\d+ checks? to confirm/);
  assert.equal(r.code, 0, 'a plain step that ran is not a failure');
});

test('PGO8 (U7): --step with an id that is not a step of the plan is refused, and nothing runs', async () => {
  const dir = slotFixture();
  const rec = recorder();
  const r = await goProject(dir, rec, ['--step', 'ss.nope']);
  assert.match(r.stdout, /refused: ss\.nope is not a step of this plan/);
  assert.equal(rec.calls.length, 0);
});

test('PGO9 (U7): with no --slot the procedure step prints ASK table and is skipped; a later plain step still runs', async () => {
  const dir = slotFixture();
  const rec = recorder();
  const r = await goProject(dir, rec, ['--step', 'ss.isolation', '--step', 'ss.access']);
  assert.match(r.stdout, /ASK table: pick one with --slot table=<value>/, r.stdout.slice(-2000));
  assert.ok(!rec.calls.some(isProcCall), 'the procedure never started');
  assert.equal(rec.calls.length, 1);
  assert.match(rec.calls[0].prompt, /Step ss\.access:/);
  assert.match(r.stdout, /^\s+ss\.isolation: skipped: values missing$/m);
  assert.match(r.stdout, /^\s+ss\.access: ran, to confirm$/m);
});

test('PGO10: a project plan\'s output says go runs every step, and no longer that an ML project plan has no runner', async () => {
  const dir = slotFixture();
  const rec = recorder();
  const r = await goProject(dir, rec, ['--step', 'ss.access']);
  assert.match(r.stdout, /^ {2}go runs every step: a step with a sourced how-to is checked by code, the others run and stay yours to confirm$/m, r.stdout.slice(0, 2500));
  assert.doesNotMatch(r.stdout, /an ML project plan has no runner yet/);
});
