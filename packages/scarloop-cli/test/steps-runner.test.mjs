// `scarloop steps ... go`: the step runner in the CLI. Real: the CLI command, the bundled reasoner (dist/steps.mjs), the folder fingerprints, the
// observed world, the ledger and its files, and a REAL test run in a real fixture folder (the fake harness runs `node --test` there and reports the
// exit code a signed read-back would prove). Faked: the harness's run route (a script of tool steps that edit and run in the folder) and the AI's
// one fact turn. Evidence rule: what counts is read from the folder, the saved ledger and the request the harness was sent, never from the AI's words.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { main } from '../src/cli.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { applySetting } from '../src/providers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { observedEvents, snapshotFolder, diffSnapshots, readTextBounded } from '../src/steps-observe.mjs';
import { stepsRunOn } from '../src/steps-runner.mjs';
import { startRepl } from '../src/repl.mjs';
import { replSteps } from '../src/steps.mjs';

const JOB = (over = {}) => ({ v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [], ...over });
const BUG = 'export const add = (a, b) => a - b;\n';
const FIXED = 'export const add = (a, b) => a + b;\n';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'steps-run-'));
  const files = {
    'package.json': JSON.stringify({ name: 'fx', type: 'module', scripts: { test: 'node --test' } }),
    'sum.mjs': BUG,
    'sum.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
  };
  for (const [n, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), t); }
  return dir;
}
/** A real run of the folder's tests, as a signed read-back would prove its exit code. */
const realTest = (dir) => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 }).status;
};

// ---- actions a step's run can take (each is one step line; `effect` really happens in the folder; `exit` is what the read-back proves)
const read = (path = 'sum.mjs') => ({ tool: 'file.read', label: path });
const edit = (path = 'sum.mjs', text = FIXED) => ({ tool: 'file.edit', label: path, effect: (dir) => writeFileSync(join(dir, path), text) });
// A test command's output is what proves it ran tests (reasoner test-outcome.ts): the fake run prints a runner summary that agrees with the exit code.
const NODE_PASS = '# tests 1\n# pass 1\n# fail 0';
const NODE_FAIL = '# tests 1\n# pass 0\n# fail 1';
const npmTest = () => ({ tool: 'shell.run', label: 'npm test', real: true });
const failingTest = (tail) => ({ tool: 'shell.run', label: 'npm test', exit: 1, tail });
const refused = (tool = 'file.edit', label = 'sum.mjs') => ({ tool, label, state: 'DENIED', reason: 'the rule refused writes here' });

/** The harness's run route as a script. `plays[step]` is a list of plays, one per attempt (the last repeats): { actions, answer, prompts }. */
function harness(dir, plays, extra = {}) {
  const log = { calls: [], asks: [] };
  const count = {};
  const stream = async (prompt, onEvent, opts) => {
    const step = /steps: (\S+)/.exec(opts.task)[1];
    const i = (count[step] = (count[step] ?? -1) + 1);
    log.calls.push({ step, prompt, opts, attempt: i + 1 });
    const list = plays[step] ?? [{ actions: [] }];
    const play = list[Math.min(i, list.length - 1)];
    onEvent({ type: 'run', cancelToken: 'tok-' + log.calls.length });
    const toolCalls = [];
    for (const a of play.actions) {
      onEvent({ type: 'step', tool: a.tool, state: 'PENDING', label: a.label });
      a.effect?.(dir);
      const exit = a.real ? realTest(dir) : a.exit;
      const state = a.state ?? (a.tool === 'file.read' ? 'READ' : 'VERIFIED');
      onEvent({ type: 'step', tool: a.tool, state, label: a.label, reason: a.reason ?? null });
      toolCalls.push({ tool: a.tool, state, ...(Number.isInteger(exit) && state === 'VERIFIED' ? { exitCode: exit, firstLine: '' } : {}), ...(a.tail !== undefined ? { tail: a.tail } : (Number.isInteger(exit) && state === 'VERIFIED' ? { tail: exit === 0 ? NODE_PASS : NODE_FAIL } : {})) });
    }
    if (play.after) play.after(dir);
    if ('status' in extra) return { status: extra.status, body: { error: 'down' } };
    return { status: 200, body: { runId: 'r' + log.calls.length, state: 'VERIFIED', answer: play.answer ?? 'Did the step.', toolCalls, ...(extra.noAcp ? {} : { acp: { agent: 'claude', prompts: play.prompts ?? 1, chats: 1 } }) } };
  };
  return { stream, log };
}
const HAPPY = () => ({
  'bf.red': [{ actions: [npmTest()] }],
  'bf.locate': [{ actions: [read('sum.test.mjs'), read('sum.mjs')] }],
  'bf.fix': [{ actions: [edit()] }],
  'bf.green': [{ actions: [npmTest()] }],
});

function setup(dir, h, extra = {}) {
  const seals = [];
  const writer = { seen: [], calls: 0, usage: {}, write: async (r) => { writer.calls += 1; writer.seen.push(r); return JOB(); } };
  const deps = {
    ...makeDeps({ home: tempHome(), cwd: dir }), pretty: null, stepsWriter: async () => writer, stepStream: h.stream,
    stepSeal: async (body) => { seals.push(body); return { status: 200, body: { state: 'VERIFIED', runId: 'seal-1', auditDigest: 'ab'.repeat(32), ruleId: 'RULE' } }; },
    ...extra,
  };
  return { deps, seals, writer };
}
const GO = ['fix the failing test in this folder', '--no', 'cause_unclear', '--no', 'handles_credentials', '--go'];
const run = (dir, h, args = GO, extra = {}) => { const s = setup(dir, h, extra); return main(['steps', ...args, '--folder', dir], s.deps).then((r) => ({ ...r, ...s })); };
const stepsRan = (h) => h.log.calls.map((c) => c.step);
const runDirOf = (deps) => { const base = join(deps.scarloopHome, 'data', 'steps'); const d = readdirSync(base).find((n) => existsSync(join(base, n, 'plan.json'))); return join(base, d); };

test('STEPS-RUN-HAPPY: bugfix end to end: red, locate, fix, green on acp:claude; every check proven by observed facts; the fixture\'s test really passes; the files are written', async () => {
  const dir = fixture();
  const h = harness(dir, HAPPY());
  const r = await run(dir, h);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(stepsRan(h), ['bf.red', 'bf.locate', 'bf.fix', 'bf.green']);
  for (const c of h.log.calls) assert.equal(c.opts.model, 'acp:claude', 'every step ran on the owner\'s Claude');
  for (const c of h.log.calls) assert.equal(c.opts.front, 'off', 'the front door (one more model call) is not used for a brief made by code');
  for (const c of ['bf.c.red', 'bf.c.cause', 'bf.c.changed', 'bf.c.green']) assert.match(r.stdout, new RegExp('✓ ' + c.replace(/\./g, '\\.')), c + ' proven');
  assert.match(r.stdout, /✓ file\.edit +sum\.mjs/, 'the step lines of the run are printed');
  assert.match(r.stdout, /DONE/);
  assert.match(r.stdout, /plan now: ✓ bf\.red -> ✓ bf\.locate -> ✓ bf\.fix -> ✓ bf\.green/);
  assert.match(r.stdout, /what moved \(derived again from scratch, no AI\):/);
  assert.equal(realTest(dir), 0, 'the fixture\'s test really passes afterwards');
  assert.equal(readFileSync(join(dir, 'sum.mjs'), 'utf8'), FIXED);
  // persistence: plan.json (with the seal), ledger.json (resumable), trace.jsonl
  const rd = runDirOf(r.deps);
  const plan = JSON.parse(readFileSync(join(rd, 'plan.json'), 'utf8'));
  assert.match(plan.seal.sha256, /^[0-9a-f]{64}$/);
  const ledger = JSON.parse(readFileSync(join(rd, 'ledger.json'), 'utf8'));
  assert.deepEqual(ledger.ledger.done.sort(), ['bf.fix', 'bf.green', 'bf.locate', 'bf.red']);
  assert.ok(ledger.ledger.obs.includes('bf_green'));
  const trace = readFileSync(join(rd, 'trace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(trace.filter((t) => t.type === 'result').length, 4);
  assert.equal(trace.at(-1).type, 'stop');
  assert.equal(trace.at(-1).kind, 'done');
});

test('STEPS-RUN-GO: nothing runs until you type go: a plan alone starts no step, a plan that is not PLAN READY does not run on go, and the brief grants nothing', async () => {
  const dir = fixture();
  const h = harness(dir, HAPPY());
  const plain = await run(dir, h, ['fix the failing test in this folder', '--no', 'cause_unclear', '--no', 'handles_credentials']);
  assert.equal(plain.code, 0);
  assert.equal(h.log.calls.length, 0, 'the harness was never asked to run anything');
  assert.match(plain.stdout, /Type go to run it/);
  assert.equal(readFileSync(join(dir, 'sum.mjs'), 'utf8'), BUG, 'the folder is untouched');
  // not ready: handles_credentials unanswered -> the plan asks; go says why and runs nothing
  const h2 = harness(dir, HAPPY());
  const notReady = await run(dir, h2, ['fix the failing test in this folder', '--no', 'cause_unclear', '--go']);
  assert.equal(h2.log.calls.length, 0);
  assert.match(notReady.stdout, /not ready: the plan is needs_input/);
  assert.equal(notReady.code, 7);
  // the brief of a real run: the step, what code will check, no grant
  const h3 = harness(dir, HAPPY());
  await run(dir, h3);
  const brief = h3.log.calls[0].prompt;
  assert.match(brief, /Step bf\.red: write a test that fails because of the bug/);
  assert.match(brief, /Code will check, after you finish, that:/);
  assert.match(brief, /nothing here allows anything/);
  assert.doesNotMatch(brief, /auto-?approve|pre-?approved|you are allowed/i);
});

test('STEPS-RUN-CLAIM: the AI says every test passes; the proven exit code says 1; the step is NOT done and the claim is never read', async () => {
  const dir = fixture();
  const plays = HAPPY();
  // the fix step claims success but changes nothing that fixes the bug; green runs the real (still failing) tests and the AI says it passed
  plays['bf.fix'] = [{ actions: [edit('sum.mjs', BUG + '// touched\n')], answer: 'Fixed it.' }];
  plays['bf.green'] = [{ actions: [npmTest()], answer: 'All tests pass now. Green. Exit code 0.' }];
  const h = harness(dir, plays);
  const r = await run(dir, h, GO, { stepsMaxReopens: 1, stepsMaxStarts: 8 });
  const greens = r.stdout.split('\n').filter((l) => /✗ bf\.c\.green/.test(l));
  assert.ok(greens.length >= 1, 'bf.c.green was not proven: ' + r.stdout);
  assert.doesNotMatch(r.stdout, /DONE/);
  assert.notEqual(r.code, 0);
  const rd = runDirOf(r.deps);
  const ledger = JSON.parse(readFileSync(join(rd, 'ledger.json'), 'utf8'));
  assert.ok(!ledger.ledger.obs.includes('bf_green'), 'bf_green was never observed');
  assert.ok(!ledger.ledger.done.includes('bf.green'));
});

test('STEPS-RUN-REPAIR: a green that fails reopens the fix and only the fix (the REPAIR block is printed), then the second green proves it; the run ends done', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.fix'] = [{ actions: [edit('sum.mjs', 'export const add = (a, b) => a * b;\n')] }, { actions: [edit()] }];   // a wrong fix first
  const h = harness(dir, plays);
  const r = await run(dir, h);
  assert.deepEqual(stepsRan(h), ['bf.red', 'bf.locate', 'bf.fix', 'bf.green', 'bf.fix', 'bf.green']);
  assert.match(r.stdout, /REPAIR +check bf\.c\.green is not proven/);
  assert.match(r.stdout, /REOPEN bf\.fix/);
  assert.doesNotMatch(r.stdout, /REOPEN bf\.red|REOPEN bf\.locate/);
  assert.match(r.stdout, /DONE/);
  assert.equal(r.code, 0);
  assert.match(h.log.calls[4].prompt, /attempt 2 of this step/);
  assert.match(h.log.calls[4].prompt, /REOPEN bf\.fix/);
  assert.equal(realTest(dir), 0);
});

test('STEPS-RUN-DENIED: a refused call halts the step, reopens nothing, asks once; resume tries it again and the rules decide the new calls', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.fix'] = [{ actions: [refused()], answer: 'I could not edit the file.' }];
  const h = harness(dir, plays);
  const r = await run(dir, h);
  assert.deepEqual(stepsRan(h), ['bf.red', 'bf.locate', 'bf.fix']);
  assert.match(r.stdout, /STOPPED: A STEP WAS REFUSED/);
  assert.match(r.stdout, /the rules refused file\.edit sum\.mjs: the rule refused writes here/);
  assert.match(r.stdout, /nothing was routed around them, nothing was reopened/);
  assert.notEqual(r.code, 0);
  const rd = runDirOf(r.deps);
  const led = JSON.parse(readFileSync(join(rd, 'ledger.json'), 'utf8'));
  assert.deepEqual(led.ledger.denied, ['bf.fix']);
  assert.deepEqual(led.ledger.failed, [], 'a refusal is not a failed check');
  assert.equal(led.ledger.reopens, 0);
  // the person decides: try again (the cause was fixed): resume
  const runId = rd.split('/').pop();
  const plays2 = HAPPY();
  const h2 = harness(dir, plays2);
  const deps2 = { ...r.deps, stepStream: h2.stream };
  const again = await main(['steps', 'resume', runId], deps2);
  assert.match(again.stdout, /you decided to try again: the rules refused a call of bf\.fix/);
  assert.deepEqual(stepsRan(h2), ['bf.fix', 'bf.green']);
  assert.match(again.stdout, /DONE/);
  assert.equal(again.code, 0);
  assert.equal(realTest(dir), 0);
});

test('STEPS-RUN-RESUME: stop between steps, then resume continues from the saved ledger: red and locate are not run again', async () => {
  const dir = fixture();
  const plays = HAPPY();
  let stopPath = null;
  // `scarloop steps stop <id>` writes STOP; here the second step\'s run asks for it, as another terminal would
  plays['bf.locate'] = [{ actions: [read('sum.mjs')], after: () => { writeFileSync(stopPath, 'stop\n'); } }];
  const h = harness(dir, plays);
  const s = setup(dir, h);
  const home = s.deps.scarloopHome;
  const orig = h.stream;
  s.deps.stepStream = async (prompt, onEvent, opts) => { if (!stopPath) { const base = join(home, 'data', 'steps'); stopPath = join(base, readdirSync(base).find((n) => existsSync(join(base, n, 'plan.json'))), 'STOP'); } return orig(prompt, onEvent, opts); };
  const r = await main(['steps', ...GO, '--folder', dir], s.deps);
  assert.deepEqual(stepsRan(h), ['bf.red', 'bf.locate']);
  assert.match(r.stdout, /STOPPED BY YOU/);
  assert.match(r.stdout, /scarloop steps resume steps-/);
  const runId = stopPath.split('/').at(-2);
  const h2 = harness(dir, HAPPY());
  const again = await main(['steps', 'resume', runId], { ...s.deps, stepStream: h2.stream });
  assert.deepEqual(stepsRan(h2), ['bf.fix', 'bf.green'], 'the ledger was restored: nothing already done ran again');
  assert.match(again.stdout, /DONE/);
  assert.equal(realTest(dir), 0);
  // `scarloop steps stop <id>` itself writes the STOP file
  const st = await main(['steps', 'stop', runId], s.deps);
  assert.match(st.stdout, /stop requested/);
  assert.ok(existsSync(join(s.deps.scarloopHome, 'data', 'steps', runId, 'STOP')));
});

test('STEPS-RUN-CAP: a green that never passes ends at the cap of repair rounds, says so, and is resumable; it does not loop', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.fix'] = [{ actions: [edit('sum.mjs', 'export const add = (a, b) => a * b;\n')] }];
  const h = harness(dir, plays);
  const r = await run(dir, h, GO, { stepsMaxReopens: 1, stepsMaxStarts: 30 });
  assert.match(r.stdout, /STOPPED: (CAP REACHED|ESCALATE)/);
  assert.ok(h.log.calls.length < 14, 'bounded: ' + h.log.calls.length);
  assert.match(r.stdout, /scarloop steps resume steps-/);
  assert.notEqual(r.code, 0);
  const h2 = harness(dir, HAPPY());
  const r2 = await run(dir, h2, GO, { stepsMaxStarts: 2 });
  assert.match(r2.stdout, /STOPPED: CAP REACHED/);
  assert.match(r2.stdout, /host\.cap \(2 steps started, the cap is 2\)/);
});

test('STEPS-RUN-HARNESS-FAULT: a harness that is down is not the model failing: the run stops, says nothing was counted, and the attempt is given back', async () => {
  const dir = fixture();
  const h = harness(dir, HAPPY(), { status: 0 });
  const r = await run(dir, h);
  assert.match(r.stdout, /STOPPED: THE RUN DID NOT COMPLETE/);
  assert.match(r.stdout, /nothing was counted against the plan/);
  const led = JSON.parse(readFileSync(join(runDirOf(r.deps), 'ledger.json'), 'utf8'));
  assert.equal(led.ledger.attempts['bf.red'] ?? 0, 0);
  const h2 = harness(dir, HAPPY(), { noAcp: true });
  const r2 = await run(dir, h2);
  assert.match(r2.stdout, /did not go through your own Claude \(acp:claude\), so its result is not used/);
});

test('STEPS-RUN-NO-OTHER-MODEL: steps run only on an acp:* model: another model id (Sarvam, DeepSeek) refuses before anything is asked', async () => {
  const dir = fixture();
  const h = harness(dir, HAPPY());
  const r = await run(dir, h, GO, { env: { ...process.env, SCARLOOP_STEPS_RUN_MODEL: 'sarvam-105b' } });
  assert.equal(h.log.calls.length, 0);
  assert.match(r.stdout, /steps run only on your own agent over ACP \(acp:claude\)/);
  assert.notEqual(r.code, 0);
});

test('STEPS-RUN-SWITCH: /settings steps run off makes go refuse; on (the default) allows it, and go is still needed', async () => {
  const dir = fixture();
  const home = tempHome();
  const store = settingsStore(home);
  const base = { scarloopHome: home };
  assert.equal(stepsRunOn(base), true, 'allowed by default');
  const off = applySetting(['steps', 'run', 'off'], { settings: store, windows: null, runtime: null });
  assert.equal(off.ok, true); assert.match(off.line, /steps run off/);
  assert.equal(stepsRunOn(base), false);
  const h = harness(dir, HAPPY());
  const s = setup(dir, h, { scarloopHome: home });
  const r = await main(['steps', ...GO, '--folder', dir], s.deps);
  assert.equal(h.log.calls.length, 0);
  assert.match(r.stdout, /running steps is off/);
  assert.equal(applySetting(['steps', 'run', 'on'], { settings: store, windows: null, runtime: null }).ok, true);
  assert.equal(stepsRunOn(base), true);
  assert.equal(stepsRunOn({ ...base, env: { SCARLOOP_STEPS_RUN: 'off' } }), false);
  assert.equal(applySetting(['steps', 'run', 'maybe'], { settings: store, windows: null, runtime: null }).ok, false);
});

test('STEPS-RUN-SEAL: the plan is sealed when you type go: its sha256 is sent as a gated note write (signed by the harness) and kept in plan.json', async () => {
  const dir = fixture();
  const h = harness(dir, HAPPY());
  const r = await run(dir, h);
  assert.equal(r.seals.length, 1);
  assert.equal(r.seals[0].tool, 'note.write');
  assert.match(r.seals[0].args.name, /^[a-z0-9][a-z0-9-]{0,63}$/, 'the harness only takes this note name shape (found by the live run: an upper-case T was refused)');
  assert.match(r.seals[0].args.name, /^steps-.*-plan-seal$/);
  const plan = JSON.parse(readFileSync(join(runDirOf(r.deps), 'plan.json'), 'utf8'));
  assert.ok(r.seals[0].args.text.includes('sha256 ' + plan.seal.sha256));
  assert.equal(createHash('sha256').update(plan.seal.json).digest('hex'), plan.seal.sha256, 'the sealed hash is the hash of the sealed plan');
  assert.equal(plan.seal.signed, true);
  assert.match(r.stdout, /plan sealed: sha256 [0-9a-f]{16}… \(signed into the audit chain/);
  assert.match(plan.seal.json, /"done_when":\[/);
  assert.match(plan.seal.json, /"order":\["bf\.red","bf\.locate","bf\.fix","bf\.green"\]/);
});

test('STEPS-RUN-SUMMARY: the runner\'s own summary line (taken from the whole proven output) rides with the tail, so a long failure report cannot hide it', async () => {
  const steps = await import('../dist/steps.mjs');
  const cfg = { testCmd: 'npm test', aliases: steps.testCmdAliases('npm test', null), preexistingTests: true };
  const noise = Array.from({ length: 60 }, (_, i) => 'AssertionError detail ' + i).join('\n');
  const seen = [{ tool: 'shell.run', state: 'VERIFIED', label: 'npm test', changed: [] }];
  const calls = [{ tool: 'shell.run', state: 'VERIFIED', exitCode: 1, tail: noise, summary: ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)' }];
  const o = observedEvents({ seen, calls, tail: [], folder: '/f', steps, cfg });
  const cmd = o.events.find((e) => e.kind === 'command');
  assert.match(cmd.tail, /Tests {2}1 failed \| 2 passed \(3\)/);
  assert.equal(steps.classifyTestRun(1, cmd.tail).outcome, 'failed');
  // a summary already inside the 60 lines is still appended at the end: the runner keeps only the last 40 lines of the tail, and the summary sits near the top
  const mid = Array.from({ length: 50 }, (_, i) => 'detail ' + i).join('\n');
  const m = observedEvents({ seen, calls: [{ tool: 'shell.run', state: 'VERIFIED', exitCode: 1, tail: ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n' + mid, summary: ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)' }], tail: [], folder: '/f', steps, cfg }).events.find((e) => e.kind === 'command');
  assert.equal(steps.classifyTestRun(1, m.tail).outcome, 'failed');
  // without the summary the same output proves nothing: it could not be read as red
  const bare = observedEvents({ seen, calls: [{ ...calls[0], summary: undefined }], tail: [], folder: '/f', steps, cfg }).events.find((e) => e.kind === 'command');
  assert.equal(steps.classifyTestRun(1, bare.tail).outcome, 'could_not_run');
});

test('STEPS-RUN-OBSERVE: the world is built from the folder and the signed exit codes: a command with no proof has no exit; a misaligned result trusts none; paths are classified', async () => {
  const steps = await import('../dist/steps.mjs');
  const cfg = { testCmd: 'npm test', aliases: steps.testCmdAliases('npm test', 'node --test'), preexistingTests: true };
  const seen = [
    { tool: 'file.read', state: 'READ', label: 'sum.mjs', changed: [] },
    { tool: 'file.edit', state: 'VERIFIED', label: 'sum.mjs', changed: ['sum.mjs'] },
    { tool: 'shell.run', state: 'VERIFIED', label: 'cd /f && npm test 2>&1', changed: ['coverage/c.json'] },
    { tool: 'shell.run', state: 'VERIFIED', label: 'npm test | tail -3', changed: [] },
  ];
  const calls = [{ tool: 'file.read', state: 'READ' }, { tool: 'file.edit', state: 'VERIFIED' }, { tool: 'shell.run', state: 'VERIFIED', exitCode: 0 }, { tool: 'shell.run', state: 'VERIFIED' }];
  const o = observedEvents({ seen, calls, tail: ['sum.test.mjs'], folder: '/f', steps, cfg });
  assert.equal(o.aligned, true);
  const kinds = o.events.map((e) => e.kind + (e.path ? ':' + e.path : '') + (e.exit !== undefined ? ':exit=' + e.exit : '') + (e.repo ? ':repo' : '') + (e.own ? ':own' : ''));
  assert.deepEqual(kinds, ['read:sum.mjs', 'change:sum.mjs', 'command:exit=0:repo', 'change:coverage/c.json:own', 'command:exit=null', 'change:sum.test.mjs']);
  assert.equal(o.events.find((e) => e.path === 'sum.test.mjs').role, 'test');
  assert.equal(o.events.find((e) => e.path === 'sum.mjs' && e.kind === 'change').role, 'source');
  const off = observedEvents({ seen, calls: calls.slice(0, 2), tail: [], folder: '/f', steps, cfg });
  assert.equal(off.aligned, false);
  assert.ok(off.events.filter((e) => e.kind === 'command').every((e) => e.exit === null), 'no exit code is trusted when the lists do not line up');
  // a read outside the folder is not a read of the project
  assert.equal(observedEvents({ seen: [{ tool: 'file.read', state: 'READ', label: '/etc/passwd', changed: [] }], calls: [{ tool: 'file.read' }], folder: '/f', steps, cfg }).events.length, 0);
  // the folder fingerprints
  const dir = fixture();
  const a = snapshotFolder(dir);
  writeFileSync(join(dir, 'sum.mjs'), FIXED);
  mkdirSync(join(dir, 'node_modules/x'), { recursive: true }); writeFileSync(join(dir, 'node_modules/x/i.js'), 'x');
  assert.deepEqual(diffSnapshots(a, snapshotFolder(dir)), ['sum.mjs'], 'a changed file; node_modules is not looked at');
  assert.equal(readTextBounded(dir, 'sum.mjs'), FIXED);
  assert.equal(readTextBounded(dir, '../etc/passwd'), null);
});

test('STEPS-RUN-LEAK: a fix that writes a key into the code fails the no-leak check when credentials are in play (the diff is scanned by code)', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.fix'] = [{ actions: [edit('sum.mjs', FIXED + 'export const k = "sk-abcdefghijklmnopqrstuvwxyz0123456789";\n')] }];
  const h = harness(dir, plays);
  // handles_credentials = yes: the noleak check is due on the green step
  const r = await run(dir, h, ['fix the failing test in this folder', '--no', 'cause_unclear', '--yes', 'handles_credentials', '--go'], { stepsMaxReopens: 1, stepsMaxStarts: 7 });
  assert.match(r.stdout, /✗ bf\.c\.noleak +secret_scan: sum\.mjs holds an API secret key/);
  assert.doesNotMatch(r.stdout, /DONE/);
});

test('STEPS-RUN-REPL: in the session: /steps plans, the questions are answered, go runs it with the steps printed as they go; typing anything else never starts a run', async () => {
  const dir = fixture();
  const h = harness(dir, HAPPY());
  const s = setup(dir, h);
  const input = new PassThrough(); const output = new PassThrough();
  let raw = ''; output.on('data', (c) => { raw += c; });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const p = startRepl({ input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws', model: 'm', project: dir }, steps: replSteps({ ...s.deps, cwd: dir }), runTask: async () => ({ status: 200, body: { runId: 'r', state: 'NO_EFFECTS', writable: true, answer: 'ok', error: null, runOutcome: null, readCheck: null, toolCalls: [], usage: { totalTokens: 1 }, budget: { maxTokens: 10 } } }), audit: async () => ({ stdout: '' }) });
  await wait(300);
  input.write('/steps fix the failing test in this folder\n'); await wait(1200);
  input.write('no\n'); await wait(300);
  input.write('no\n'); await wait(300);
  assert.equal(h.log.calls.length, 0, 'answering questions starts nothing');
  assert.match(raw, /PLAN READY/);
  input.write('go\n'); await wait(6000);
  assert.deepEqual(stepsRan(h), ['bf.red', 'bf.locate', 'bf.fix', 'bf.green']);
  assert.match(raw, /go: carrying out the plan/);
  assert.match(raw, /✓ shell\.run +npm test/);
  assert.match(raw, /DONE/);
  input.write('/exit\n'); input.end(); await Promise.race([p, wait(1500)]);
  assert.equal(realTest(dir), 0);
});

test('STEPS-RUN-ASK: when the rules ask the person, nothing approves for them: with no one to ask the call is refused (never allowed)', async () => {
  const dir = fixture();
  const answers = [];
  const plays = HAPPY();
  const inner = harness(dir, plays);
  const stream = async (prompt, onEvent, opts) => { if (opts.task.startsWith('steps: bf.red')) onEvent({ type: 'ask', id: 'a1', tool: 'shell.run', label: 'rm -rf x' }); return inner.stream(prompt, onEvent, opts); };
  const h = { stream, log: inner.log };
  await run(dir, h, GO, { stepAnswer: async (reply) => { answers.push(reply); return { status: 200, body: {} }; } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(answers.length, 1);
  assert.equal(answers[0].allow, false);
  assert.equal(answers[0].id, 'a1');
});

test('STEPS-RUN-CALLS: a budget of model calls stops the run between steps and says so; the saved run resumes', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.red'] = [{ actions: [npmTest()], prompts: 5 }];
  const h = harness(dir, plays);
  const r = await run(dir, h, GO, { stepsMaxCalls: 5 });
  assert.deepEqual(stepsRan(h), ['bf.red']);
  assert.match(r.stdout, /STOPPED: CAP REACHED/);
  assert.match(r.stdout, /host\.cap \(5 model calls used, the cap is 5\)/);
});

// ---- 2026-11-19: a real run saw `npm test` exit 1 and kept only the exit code; npm's own log counted as a source change ------------------------------
const KEY = 'AK' + 'IAABCDEFGHIJKLMNOP';   // an AWS-key shape, split so no secret-shaped literal sits in this file

test('STEPS-RUN-TAIL: a failed test command\'s last lines (read-back proved, redacted, bounded) are in the ledger\'s world events and printed under the step lines', async () => {
  const dir = fixture();
  const plays = HAPPY();
  const noise = Array.from({ length: 80 }, (_, i) => 'noise line ' + i).join('\n');
  plays['bf.red'] = [{ actions: [failingTest(noise + '\nError: EPERM: operation not permitted, open \'/x/.vite-temp/a.mjs\'\nkey ' + KEY + ' was here\n' + 'x'.repeat(900))] }];
  const h = harness(dir, plays);
  const r = await run(dir, h, GO, { stepsMaxStarts: 1 });
  assert.match(r.stdout, /✗ npm test exited 1; its last lines:/, r.stdout);
  assert.match(r.stdout, /│ .*\.vite-temp\/a\.mjs/, 'the cause is on the screen');
  assert.doesNotMatch(r.stdout, new RegExp(KEY), 'a secret-shaped value is never printed');
  const led = JSON.parse(readFileSync(join(runDirOf(r.deps), 'ledger.json'), 'utf8'));
  const cmd = led.world.events.find((e) => e.kind === 'command');
  assert.equal(cmd.exit, 1);
  assert.match(cmd.tail, /EPERM: operation not permitted/);
  assert.doesNotMatch(cmd.tail, new RegExp(KEY));
  assert.match(cmd.tail, /\[withheld\]/);
  assert.ok(cmd.tail.split('\n').length <= 40, 'at most 40 lines');
  assert.ok(cmd.tail.length <= 4001, 'size capped');
  assert.doesNotMatch(cmd.tail, /noise line 3\b/, 'the LAST lines, not the first');
});

test('STEPS-RUN-COULD-NOT-RUN: a test that could not run (sandbox EPERM, exit 1) is neither red nor green: the run STOPS and shows why; no REPAIR, no second try', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.red'] = [{ actions: [failingTest('failed to load config\nError: EPERM: operation not permitted, open \'/x/tools/setup.mjs\'\n Test Files  1 failed (1)\n      Tests  no tests')] }];
  const h = harness(dir, plays);
  const r = await run(dir, h, GO, {});
  assert.match(r.stdout, /STOPPED: THE TEST COULD NOT RUN HERE/, r.stdout);
  assert.match(r.stdout, /the test could not run here: its last lines were/);
  assert.match(r.stdout, /EPERM: operation not permitted/, 'the cause is on the screen');
  assert.doesNotMatch(r.stdout, /REPAIR|✓ bf\.c\.red/, 'not red, no repair');
  assert.deepEqual(h.log.calls.map((c) => c.step), ['bf.red'], 'one run, no retry, no next step');
});

test('STEPS-RUN-TAIL-UNPROVEN: output with no proven exit code is never kept (a command the read-back did not prove has no exit and no tail)', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.red'] = [{ actions: [{ tool: 'shell.run', label: 'npm test', state: 'UNCERTAIN', exit: 1, tail: 'it said it passed' }] }];
  const h = harness(dir, plays);
  const r = await run(dir, h, GO, { stepsMaxStarts: 1 });
  const led = JSON.parse(readFileSync(join(runDirOf(r.deps), 'ledger.json'), 'utf8'));
  const cmd = led.world.events.find((e) => e.kind === 'command');
  assert.equal(cmd.exit, null);
  assert.equal(cmd.tail, undefined);
});

const only = (dir, path, text = 'log\n') => ({ actions: [{ tool: 'file.write', label: path, effect: (d) => { mkdirSync(dirname(join(d, path)), { recursive: true }); writeFileSync(join(d, path), text); } }] });

test('STEPS-RUN-ARTEFACT: a step whose only change is a tool artefact (npm\'s own log) does NOT satisfy bf.c.changed; the same step changing the source does', async () => {
  const dir = fixture();
  const plays = HAPPY();
  plays['bf.fix'] = [only(dir, '.npm/_logs/2026-11-19T16_20_06_361Z-debug-0.log')];
  const h = harness(dir, plays);
  const r = await run(dir, h, GO, { stepsMaxReopens: 0, stepsMaxStarts: 4 });
  assert.match(r.stdout, /✗ bf\.c\.changed/, r.stdout);
  assert.doesNotMatch(r.stdout, /DONE/);
  const led = JSON.parse(readFileSync(join(runDirOf(r.deps), 'ledger.json'), 'utf8'));
  const ch = led.world.events.filter((e) => e.kind === 'change');
  assert.ok(ch.length > 0 && ch.every((e) => e.role === 'artefact'), JSON.stringify(ch));
  assert.ok(!led.ledger.obs.includes('bf_changed'), 'bf_changed was never observed');
});

test('STEPS-RUN-ARTEFACT-IGNORED: the principled rule: a file git ignores is an artefact whatever its folder is called; a file git tracks (even under dist/) and a new untracked file stay source', async () => {
  const dir = fixture();
  writeFileSync(join(dir, '.gitignore'), 'scratch-out/\n');
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'kept.js'), 'export {};\n');
  const g = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  g('init', '-q'); g('add', '-A', '-f'); g('commit', '-q', '-m', 'x');
  const steps = await import('../dist/steps.mjs');
  const cfg = { testCmd: 'npm test', aliases: ['npm test'], preexistingTests: true };
  const seen = [{ tool: 'file.write', state: 'VERIFIED', label: 'x', changed: ['scratch-out/a.txt', 'dist/kept.js', 'fresh-source.mjs', 'weird/.npm/log.txt'] }];
  const { events } = observedEvents({ seen, calls: [{ tool: 'file.write', state: 'VERIFIED' }], folder: dir, steps, cfg });
  const role = Object.fromEntries(events.filter((e) => e.kind === 'change').map((e) => [e.path, e.role]));
  assert.deepEqual(role, { 'scratch-out/a.txt': 'artefact', 'dist/kept.js': 'source', 'fresh-source.mjs': 'source', 'weird/.npm/log.txt': 'artefact' });
  // no git at all (a plain folder): only the small fixed list decides
  const plain = mkdtempSync(join(tmpdir(), 'steps-plain-'));
  const again = observedEvents({ seen, calls: [{ tool: 'file.write', state: 'VERIFIED' }], folder: plain, steps, cfg }).events.filter((e) => e.kind === 'change');
  assert.deepEqual(Object.fromEntries(again.map((e) => [e.path, e.role])), { 'scratch-out/a.txt': 'source', 'dist/kept.js': 'artefact', 'fresh-source.mjs': 'source', 'weird/.npm/log.txt': 'artefact' });
});
