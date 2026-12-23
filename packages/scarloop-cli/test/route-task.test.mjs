// `scarloop steps <words>` routes the words to a step procedure, a job, a project or a plain run, and a step pick is
// checked against the folder by code before anything runs. Real: the CLI command (main), the bundled reasoner
// (dist/steps.mjs), the shipped procedures, readHostFacts and the slot finders over real fixture folders. Faked: the
// model (canned replies through deps.stepsWriter), the scratch-database fact (set per test so this Mac's own Postgres
// never decides), the plan run (deps.stepsRunPlan records what it is given) and the plan seal. No model is called.
// Headless.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../src/cli.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { readHostFacts } from '../src/steps-host.mjs';

const STEP = { v: 1, step: 'ssp_isolation' };
const NONE = { v: 1, class: null, has: [], lacks: [], wants: [] };
const W = 'make the appointments table tenant-isolated';

const PKG = JSON.stringify({ name: 'h1', type: 'module', scripts: { test: 'node --test', migrate: 'node migrate.mjs' } });
const TEST_FILE = "import test from 'node:test';\ntest('a', () => {});\n";
const APPTS = 'CREATE TABLE appointments (\n  id uuid PRIMARY KEY,\n  workspace_id uuid NOT NULL,\n  title text\n);\n';
const APPTS_TWO = 'CREATE TABLE appointments (\n  id uuid PRIMARY KEY,\n  workspace_id uuid NOT NULL,\n  org_id uuid NOT NULL,\n  title text\n);\n';
const RLS = 'ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;\nALTER TABLE appointments FORCE ROW LEVEL SECURITY;\n';

function fixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'route-task-'));
  for (const [n, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), text); }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const H1 = (t) => fixture(t, { 'db/migrations/001_appointments.sql': APPTS, 'package.json': PKG, 'test/a.test.mjs': TEST_FILE });
const H1_RLS = (t) => fixture(t, { 'db/migrations/001_appointments.sql': APPTS, 'db/migrations/002_appointments_rls.sql': RLS, 'package.json': PKG, 'test/a.test.mjs': TEST_FILE });
const NOMIG = (t) => fixture(t, { 'package.json': PKG, 'test/a.test.mjs': TEST_FILE });
const TWO = (t) => fixture(t, { 'db/migrations/001_appointments.sql': APPTS_TWO, 'package.json': PKG, 'test/a.test.mjs': TEST_FILE });

/** The harness's run route as a recorder (the plan run is faked below, so this should stay unused). */
function recorder() {
  const calls = [];
  const stream = async (prompt, onEvent, opts) => {
    calls.push({ prompt, opts });
    onEvent({ type: 'run', cancelToken: 'tok-' + calls.length });
    return { status: 200, body: { runId: 'r' + calls.length, state: 'VERIFIED', answer: 'Did the step.', toolCalls: [], acp: { agent: 'claude', prompts: 1, chats: 1 } } };
  };
  return { calls, stream };
}

/** A model that answers the replies in order, as a FactWriter does (providerFactWriter hands back jsonFromText's value): an object reply is the parsed object, a string reply is text the parse must refuse. */
function canned(...replies) {
  const calls = [];
  return {
    calls,
    async write(request) {
      calls.push(request);
      if (calls.length > replies.length) throw new Error('no more canned replies');
      const reply = replies[calls.length - 1];
      return reply;
    },
  };
}

async function run(dir, writer, { scratch = true, extra = [], words = W, blocks = false } = {}) {
  const runs = [];
  const rec = recorder();
  const deps = {
    ...makeDeps({ home: tempHome(), cwd: dir }), pretty: null, ...(blocks ? {} : { planBlocks: false }), stepStream: rec.stream,
    stepSeal: async () => ({ status: 200, body: { state: 'VERIFIED', runId: 'seal-1', auditDigest: 'ab'.repeat(32), ruleId: 'RULE' } }),
    stepsWriter: async () => writer,
    readHostFacts: (folder) => ({ ...readHostFacts(folder), scratchDb: scratch }),
    stepsRunPlan: async (args) => { runs.push(args); return { stop: { kind: 'done', step: null, verdict: 'done', why: '', lines: [] } }; },
  };
  const r = await main(['steps', words, '--folder', dir, '--no-ask', ...extra], deps);
  return { r, runs, seen: writer.calls, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

test('R0-1: the right pick runs its step procedure, with code-filled slots and the step set only', async (t) => {
  const dir = H1(t);
  const { runs, seen, out } = await run(dir, canned(STEP), { extra: ['--go'] });
  assert.equal(seen.length, 1, out);
  assert.ok(out.includes('the AI picked ssp-isolation; code checked it against the folder: migrations_dir db/migrations'), out);
  assert.ok(out.includes('table appointments (named in your words; CREATE TABLE in db/migrations/001_appointments.sql)'), out);
  assert.ok(out.includes('tenant_column workspace_id (the one tenant column of appointments (db/migrations/001_appointments.sql))'), out);
  assert.equal(runs.length, 1, out);
  assert.equal(runs[0].input.base.task_class, 'ssp_isolation');
  assert.deepEqual(runs[0].input.host.slots.table, { value: 'appointments', from: 'code', evidence: 'named in your words; CREATE TABLE in db/migrations/001_appointments.sql' });
  assert.equal(runs[0].input.host.slots.tenant_column.value, 'workspace_id');
  // THE SETS STAY APART
  const steps = await import('../dist/steps.mjs');
  const jobKinds = new Set(steps.loadShippedProcedures().kinds.map((x) => x.kind));
  const given = runs[0].knowledge.proc.kinds.map((x) => x.kind);
  assert.ok(given.includes('ssp-isolation'), given.join(', '));
  assert.ok(!given.some((k) => jobKinds.has(k)), 'a merged set would run a job procedure in step mode: isStepProcedure is some()');
});

test('R0-2: an already-isolated table is refused by code with the exact reason, the reason goes back for one re-pick, and the output says why', async (t) => {
  const dir = H1_RLS(t);
  const reason = 'appointments already has row security in db/migrations/002_appointments_rls.sql; this procedure adds it, so it does not fit';
  const { runs, seen, out } = await run(dir, canned(STEP, STEP), { extra: ['--go'] });
  assert.equal(seen.length, 2, out);
  assert.deepEqual(seen[1].repair, [reason]);
  assert.ok(out.includes('  no procedure fit: ' + reason), out);
  assert.ok(!out.includes('code checked it against the folder'), out);
  assert.equal(runs.length, 0);
});

test('R0-3: no table of the folder named in the words', async (t) => {
  const dir = H1(t);
  const { out } = await run(dir, canned(STEP, STEP), { words: 'make the bookings table tenant-isolated' });
  assert.ok(out.includes('no procedure fit: I picked tenant isolation but none of the tables in db/migrations is named in your words'), out);
});

test('R0-4: no migrations folder', async (t) => {
  const dir = NOMIG(t);
  const { out } = await run(dir, canned(STEP, STEP));
  assert.ok(out.includes('no procedure fit: I picked tenant isolation but this folder has no folder of .sql migrations'), out);
});

test('R0-5: two tenant columns ask the person, and the run waits for the value', async (t) => {
  const first = await run(TWO(t), canned(STEP), { extra: ['--go'] });
  for (const s of ['ASK tenant_column: which column of appointments holds the tenant? --slot tenant_column=<name>', '    - workspace_id', '    - org_id', 'not ready: code needs tenant_column first']) {
    assert.ok(first.out.includes(s), s + '\n' + first.out);
  }
  assert.equal(first.runs.length, 0);

  const second = await run(TWO(t), canned(STEP), { extra: ['--go', '--slot', 'tenant_column=org_id'] });
  assert.equal(second.runs.length, 1, second.out);
  assert.deepEqual(second.runs[0].input.host.slots.tenant_column, { value: 'org_id', from: 'person', evidence: 'you typed it' });
});

test('R0-6: no scratch database: plain at once, no re-pick', async (t) => {
  const dir = H1(t);
  const { seen, out } = await run(dir, canned(STEP), { scratch: false });
  assert.equal(seen.length, 1, out);
  assert.ok(out.includes('no procedure fit: tenant isolation needs a scratch database (db.scratch_test), and this computer has none'), out);
});

test('R0-7: garbage ends INVALID', async (t) => {
  const dir = H1(t);
  const { r, seen, out } = await run(dir, canned('not json', 'still not json'));
  assert.equal(seen.length, 2, out);
  assert.notEqual(r.code, 0, out);
  assert.ok(out.includes("the AI's facts were refused, so nothing is planned (2 calls)"), out);
});

test('R0-8: each mixed shape and a step word outside the list ends INVALID', async (t) => {
  const cases = [
    ['step+class', { ...STEP, class: 'fix_bug' }, 'the answer mixes shape S (step) and shape J (class); write one of them'],
    ['step+kinds', { ...STEP, kinds: ['llm-app'] }, 'the answer mixes shape S (step) and shape P (kinds); write one of them'],
    ['unknown step', { v: 1, step: 'ssp_nope' }, 'unknown step class "ssp_nope"'],
  ];
  for (const [name, reply, text] of cases) {
    const dir = H1(t);
    const { r, seen, out } = await run(dir, canned(reply, reply));
    assert.equal(seen.length, 2, `${name}: ${out}`);
    assert.notEqual(r.code, 0, `${name}: ${out}`);
    assert.ok(out.includes("the AI's facts were refused"), `${name}: ${out}`);
    assert.ok(out.includes(text), `${name}: ${out}`);
  }
});

test('R0-9: class null runs plain with today\'s card', async (t) => {
  const dir = H1(t);
  const { out } = await run(dir, canned(NONE));
  assert.ok(out.includes('No procedure fits this job'), out);
  assert.ok(!out.includes('code checked it against the folder'), out);
  assert.ok(!out.includes('no procedure fit:'), out);
});

test('R0-10: the isolation class is offered to the model', async (t) => {
  const dir = H1(t);
  const calls = [];
  const honest = {
    calls,
    async write(request) {
      calls.push(request);
      return request.vocabulary.kinds.includes('ssp_isolation') ? STEP : NONE;
    },
  };
  const { out } = await run(dir, honest);
  assert.ok(out.includes('the AI picked ssp-isolation; code checked it against the folder: '), out);
});

test('R0-11: a step session gets the plan blocks of its planned steps (it is job-like, never "no step is planned yet")', async (t) => {
  const dir = H1(t);
  const { out } = await run(dir, canned(STEP), { extra: ['--go'], blocks: true });
  assert.ok(out.includes('the AI picked ssp-isolation'), out);
  assert.ok(!out.includes('no step is planned yet'), out);
});
