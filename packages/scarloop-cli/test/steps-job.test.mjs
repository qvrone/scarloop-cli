// `scarloop steps` on Claude's own harness: ONE held Claude session (POST /v1/acp-jobs) for the whole job, opt-in with
// `/settings steps harness claude`. No model here: the `deps.stepJob` seam scripts the job and records every op it is
// sent; the folder, the observed world, the reasoner bundle (dist/steps.mjs) and the real `node --test` run are real.
//
// Sabotage (run by hand, then reverted): opening a job per step (move `exec.open()` into the step executor, or drop
// the shared `job` in goProject) must turn JOB1 and JOB6 red; dropping the tick snapshot in makeJobExecutor (return
// early on `tick`) must turn JOB2 red, because the file Claude wrote is then only seen at the scratch-test line and
// lands AFTER the command. Answering a `reason` event without the prompt's own token (post `token: hold.token` from an
// older prompt, or null) must turn JOB7 red ("the reply carries the prompt's own token").
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { applySetting } from '../src/providers.mjs';
import { settingsStore } from '../src/compact.mjs';
import { JOB_PREFACE, makeJobExecutor, stepsHarnessOf } from '../src/steps-runner.mjs';
import { ANY_TASK_LINE, NO_PROCEDURE_OFFER, StepsRun } from '../src/steps.mjs';
import { styler } from '../src/ui.mjs';

const JOB = (over = {}) => ({ v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [], ...over });
const BUG = 'export const add = (a, b) => a - b;\n';
const FIXED = 'export const add = (a, b) => a + b;\n';
const NODE_PASS = '# tests 1\n# pass 1\n# fail 0';
const NODE_FAIL = '# tests 1\n# pass 0\n# fail 1';
const TOKENS = { totalTokens: 30, input: 10, cachedRead: 0, cachedWrite: 0, output: 20, source: 'usage' };

/** The bugfix fixture of steps-runner.test.mjs. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'steps-job-'));
  const files = {
    'package.json': JSON.stringify({ name: 'fx', type: 'module', scripts: { test: 'node --test' } }),
    'sum.mjs': BUG,
    'sum.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
  };
  for (const [n, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), t); }
  return dir;
}
const realTest = (dir) => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 }).status;
};
/** An env with none of the steps switches set from outside the test. */
const cleanEnv = (over = {}) => {
  const env = { ...process.env };
  for (const k of ['SCARLOOP_STEPS_HARNESS', 'SCARLOOP_STEPS_RUN_MODEL', 'SCARLOOP_STEPS_RUN', 'SCARLOOP_STEPS', 'SCARLOOP_STEPS_REASONER', 'SCARLOOP_STEPS_BATCH']) delete env[k];
  return { ...env, ...over };
};

/** A scarloop_run line as U10b streams it: tick, the proven step line, tick. */
const scarloopRun = (dir, label = 'npm test') => (on) => {
  on({ type: 'tick' });
  const exit = realTest(dir);
  on({ type: 'step', tool: 'shell.run', state: 'VERIFIED', label, exitCode: exit, tail: exit === 0 ? NODE_PASS : NODE_FAIL });
  on({ type: 'tick' });
};
const BUGFIX_PLAYS = (dir) => ({
  'bf.red': [scarloopRun(dir)],
  'bf.locate': [(on) => { on({ type: 'step', tool: 'file.read', state: 'READ', label: 'sum.test.mjs' }); on({ type: 'step', tool: 'file.read', state: 'READ', label: 'sum.mjs' }); }],
  // Claude's own Edit: it writes the file itself, so the line is UNCERTAIN; the folder shows the change.
  'bf.fix': [(on) => { writeFileSync(join(dir, 'sum.mjs'), FIXED); on({ type: 'step', tool: 'acp.edit', state: 'UNCERTAIN', label: 'sum.mjs' }); }],
  'bf.green': [scarloopRun(dir)],
});

/** The /v1/acp-jobs seam: records every op; `prompt` plays the step named in the brief. `failOn(promptIndex)` throws there. */
function jobSeam(plays, { failOn = null, stepOf = (text) => /Step (\S+?):/.exec(text)?.[1] ?? null } = {}) {
  const ops = [];
  let opened = 0;
  const stepJob = async (op, body, onEvent) => {
    ops.push({ op, ...body });
    if (op === 'open') { opened += 1; return { status: 200, body: { jobId: 'job-' + opened } }; }
    if (op === 'close') return { status: 200, body: {} };
    if (op === 'reply') return { status: 200, body: { answered: true } };
    const n = ops.filter((o) => o.op === 'prompt').length;
    if (failOn !== null && n === failOn) throw new Error('the job broke mid-run');
    onEvent?.({ type: 'run', cancelToken: 'tok-' + n });
    // A play may be async (a `reason` play waits for its reply, as the harness's scarloop_reason call does).
    for (const play of plays[stepOf(body.text)] ?? []) await play(onEvent);
    return { status: 200, body: { stopReason: 'end_turn', tokens: TOKENS, permissions: [], toolCalls: [] } };
  };
  return { stepJob, ops, of: (op) => ops.filter((o) => o.op === op) };
}

const GO = ['fix the failing test in this folder', '--no', 'cause_unclear', '--no', 'handles_credentials', '--go'];
function depsFor(dir, extra = {}) {
  const writer = { seen: [], calls: 0, usage: {}, write: async (r) => { writer.calls += 1; writer.seen.push(r); return JOB(); } };
  return {
    ...makeDeps({ home: tempHome(), cwd: dir }), pretty: null, stepsWriter: async () => writer, env: cleanEnv(),
    stepSeal: async () => ({ status: 200, body: { state: 'VERIFIED', runId: 'seal-1', auditDigest: 'ab'.repeat(32), ruleId: 'RULE' } }),
    stepStream: async () => { throw new Error('the scarloop harness route must not be used under steps harness claude'); },
    ...extra,
  };
}
const harnessClaude = (home) => {
  const r = applySetting(['steps', 'harness', 'claude'], { settings: settingsStore(home), windows: null, runtime: null });
  assert.equal(r.ok, true, r.line);
};

test('JOB1: a job plan under steps harness claude: ONE open, one prompt per step run, ONE close; every prompt starts with JOB_PREFACE', async () => {
  const dir = fixture();
  const home = tempHome();
  harnessClaude(home);
  assert.equal(stepsHarnessOf({ scarloopHome: home, env: cleanEnv() }), 'claude');
  const seam = jobSeam(BUGFIX_PLAYS(dir));
  // The per-step path (one prompt per step run); batch mode is covered by JOB11, so it is off here.
  const deps = depsFor(dir, { scarloopHome: home, stepJob: seam.stepJob, env: cleanEnv({ SCARLOOP_STEPS_BATCH: 'off' }) });
  const r = await main(['steps', ...GO, '--folder', dir], deps);
  const stepRuns = (r.stdout.match(/── step /g) ?? []).length;
  assert.ok(stepRuns >= 1, r.stdout + r.stderr);
  assert.equal(seam.of('open').length, 1, 'exactly one job for the whole run');
  assert.deepEqual(seam.of('open')[0], { op: 'open', agent: 'claude', cwd: dir });
  assert.equal(seam.of('prompt').length, stepRuns, 'one prompt per step run');
  for (const p of seam.of('prompt')) {
    assert.ok(p.text.startsWith(JOB_PREFACE), 'the prompt starts with the preface');
    assert.equal(p.jobId, 'job-1', 'every step is a prompt on the one job');
  }
  assert.equal(seam.of('close').length, 1);
  assert.equal(seam.ops.at(-1).op, 'close', 'closed after the last step');
  assert.match(r.stdout, /harness: Claude's own \(one session for the whole job; commands run through Scarloop\)/);
  assert.equal((r.stdout.match(/harness: Claude's own/g) ?? []).length, 1, 'printed once');
});

/** A direct executor over a fixture folder, with the real reasoner bundle. */
async function directExec(dir, plays) {
  const steps = await import('../dist/steps.mjs');
  const cfg = { testCmd: 'npm test', aliases: steps.testCmdAliases('npm test', 'node --test'), preexistingTests: true };
  const seam = jobSeam(plays, { stepOf: () => 'x' });
  const lines = [];
  const exec = makeJobExecutor({ deps: { scarloopHome: tempHome(), env: cleanEnv(), stepJob: seam.stepJob }, folder: dir, steps, cfg, s: styler(false), emit: (l) => lines.push(...l), model: 'acp:claude', hold: { token: null, cancelled: false } });
  assert.equal(await exec.open(), true);
  const o = await exec({ step: 'x', brief: 'Step x: do it.', attempt: 1 });
  await exec.close();
  return { o, seam, lines };
}

test('JOB2: a file Claude wrote between two ticks is observed BEFORE the db.scratch_test command that follows it', async () => {
  const dir = fixture();
  const { o } = await directExec(dir, { x: [(on) => {
    on({ type: 'tick' });
    mkdirSync(join(dir, 'migrations'), { recursive: true });
    writeFileSync(join(dir, 'migrations', '001_add.sql'), 'create table t (id int);\n');
    on({ type: 'tick' });
    on({ type: 'step', tool: 'db.scratch_test', state: 'VERIFIED', label: 'npm test', exitCode: 0, scratch: 'passed', tail: NODE_PASS });
    on({ type: 'tick' });
  }] });
  assert.equal(o.error, null);
  const kinds = o.events.map((e) => e.kind + (e.path ? ':' + e.path : ''));
  const change = kinds.indexOf('change:migrations/001_add.sql');
  const command = kinds.indexOf('command');
  assert.ok(change >= 0 && command >= 0, JSON.stringify(kinds));
  assert.ok(change < command, 'the change comes before the command: ' + JSON.stringify(kinds));
  assert.equal(o.events.find((e) => e.path === 'migrations/001_add.sql').own, undefined, 'it is Claude\'s own write, not the command\'s output');
  const cmd = o.events[command];
  assert.equal(cmd.exit, 0);
  assert.equal(cmd.scratch, 'passed');
  assert.equal(o.tokenCount.input, 10, 'Claude\'s own count from the prompt result');
  assert.equal(o.tokens, 30);
});

test('JOB3: an acp.edit line never yields an exit code (even one it carries); a proven shell.run line with exitCode 0 is a command that ran ok', async () => {
  const dir = fixture();
  const { o, lines } = await directExec(dir, { x: [(on) => {
    writeFileSync(join(dir, 'sum.mjs'), FIXED);
    on({ type: 'step', tool: 'acp.edit', state: 'UNCERTAIN', label: 'sum.mjs', exitCode: 0, tail: NODE_PASS });
    on({ type: 'tick' });
    on({ type: 'step', tool: 'shell.run', state: 'VERIFIED', label: 'npm test', exitCode: 0, tail: NODE_PASS });
    on({ type: 'tick' });
  }] });
  const commands = o.events.filter((e) => e.kind === 'command');
  assert.equal(commands.length, 1, 'only the scarloop_run line is a command: ' + JSON.stringify(o.events));
  assert.equal(commands[0].line, 'npm test');
  assert.equal(commands[0].exit, 0, 'command_ran_ok: the harness proved exit 0 by read-back');
  assert.ok(o.events.filter((e) => e.kind !== 'command').every((e) => e.exit === undefined), 'nothing else carries an exit code');
  assert.deepEqual(o.events.filter((e) => e.kind === 'change').map((e) => e.path), ['sum.mjs']);
  assert.ok(lines.some((l) => /acp\.edit/.test(l)), 'Claude\'s own edit line is printed');
  assert.ok(!lines.some((l) => /scarloop\.tick/.test(l)), 'ticks are not printed as steps');
});

test('JOB4: an error mid-run still sends close (finally)', async () => {
  const dir = fixture();
  const home = tempHome();
  harnessClaude(home);
  const seam = jobSeam(BUGFIX_PLAYS(dir), { failOn: 2 });
  const deps = depsFor(dir, { scarloopHome: home, stepJob: seam.stepJob });
  await main(['steps', ...GO, '--folder', dir], deps).catch(() => null);
  assert.equal(seam.of('open').length, 1);
  assert.ok(seam.of('prompt').length >= 2, 'the error came on the second prompt');
  assert.equal(seam.of('close').length, 1, 'the job was closed');
  assert.equal(seam.ops.at(-1).op, 'close');
  assert.equal(seam.of('close')[0].jobId, 'job-1');
});

test('JOB5: the default (no setting) never calls stepJob: today\'s path, one gated run per step on the scarloop route', async () => {
  const dir = fixture();
  const seam = jobSeam({});
  let streamed = 0;
  const stepStream = async (prompt, onEvent) => {
    streamed += 1;
    onEvent({ type: 'run', cancelToken: 'tok' });
    return { status: 200, body: { runId: 'r', state: 'VERIFIED', answer: 'ok', toolCalls: [], acp: { agent: 'claude', prompts: 1, chats: 1 } } };
  };
  const deps = depsFor(dir, { stepJob: seam.stepJob, stepStream, stepsMaxStarts: 1 });
  assert.equal(stepsHarnessOf(deps), 'scarloop');
  const r = await main(['steps', ...GO, '--folder', dir], deps);
  assert.ok(streamed >= 1, 'the scarloop route ran the step: ' + r.stdout + r.stderr);
  assert.equal(seam.ops.length, 0, 'no job op was ever sent');
  assert.doesNotMatch(r.stdout, /harness: Claude's own/);
  // claude asked for on another run model: it says so and uses the scarloop harness
  const seam2 = jobSeam({});
  const deps2 = depsFor(dir, { stepJob: seam2.stepJob, stepStream, stepsMaxStarts: 1, env: cleanEnv({ SCARLOOP_STEPS_HARNESS: 'claude', SCARLOOP_STEPS_RUN_MODEL: 'acp:other' }) });
  const r2 = await main(['steps', ...GO, '--folder', dir], deps2);
  assert.match(r2.stdout, /steps harness claude needs the acp:claude run model; using the scarloop harness/);
  assert.equal(seam2.ops.length, 0);
});

test('JOB6: a project go (U7) with two steps under steps harness claude opens ONE job for both and closes it once', async () => {
  const dir = fixture();
  const real = await import('../dist/steps.mjs');
  // both steps have no sourced how-to, so each is one plain run (runPlainStep)
  const steps = { ...real, loadShippedStepProcedures: () => ({ kinds: [] }), stepProcedureFor: () => null };
  const seam = jobSeam({ 'p.one': [(on) => { writeFileSync(join(dir, 'one.txt'), '1\n'); on({ type: 'tick' }); }], 'p.two': [scarloopRun(dir)] });
  const deps = { scarloopHome: tempHome(), env: cleanEnv({ SCARLOOP_STEPS_HARNESS: 'claude' }), stepJob: seam.stepJob };
  const session = { path: 'project', derivation: { order: ['p.one', 'p.two'] }, host: { testCmd: 'npm test', testFiles: 1 }, runInput: () => null, questions: () => [] };
  const run = new StepsRun(session, styler(false), { deps, steps, knowledge: { project: null }, runId: 'steps-20261125T000000-abcd', folder: dir, hold: { token: null, cancelled: false }, words: 'a project', givenSlots: {}, onlySteps: [] });
  const out = await run.goProject(null);
  const text = out.lines.join('\n');
  assert.equal(seam.of('open').length, 1, 'one job for the whole go: ' + text);
  assert.equal(seam.of('prompt').length, 2, 'one prompt per step');
  assert.deepEqual(seam.of('prompt').map((p) => p.jobId), ['job-1', 'job-1'], 'both steps on the same job');
  assert.equal(seam.of('close').length, 1);
  assert.equal(seam.ops.at(-1).op, 'close');
  assert.match(text, /p\.one: ran, to confirm/);
  assert.match(text, /p\.two: ran, to confirm/);
  assert.equal((text.match(/harness: Claude's own/g) ?? []).length, 1, 'the header is printed once for the go');
});

/** A scarloop_reason question mid-prompt, as the harness relays it: the play waits (as the MCP call does) until a reply for `id` was posted. */
const reasonPlay = (seam, id, args) => async (on) => {
  on({ type: 'reason', id, args });
  const end = Date.now() + 10_000;
  while (!seam().of('reply').some((r) => r.id === id)) {
    if (Date.now() > end) throw new Error('no reply was posted for ' + id);
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('JOB7 (U11a): a `reason` event mid-prompt calls ctx.reasoner once and posts `reply` with THIS prompt\'s token; no step line; the run trace has a reason line', async () => {
  // The executor alone: a spy reasoner and a spy trace.
  const dir = fixture();
  let seamRef = null;
  const asked = [];
  const traced = [];
  const plays = { x: [(on) => reasonPlay(() => seamRef, 'q1', { ask: 'next' })(on), (on) => { on({ type: 'tick' }); on({ type: 'step', tool: 'shell.run', state: 'VERIFIED', label: 'npm test', exitCode: 0, tail: NODE_PASS }); on({ type: 'tick' }); }] };
  const steps = await import('../dist/steps.mjs');
  const cfg = { testCmd: 'npm test', aliases: steps.testCmdAliases('npm test', 'node --test'), preexistingTests: true };
  seamRef = jobSeam(plays, { stepOf: () => 'x' });
  const exec = makeJobExecutor({ deps: { scarloopHome: tempHome(), env: cleanEnv(), stepJob: seamRef.stepJob }, folder: dir, steps, cfg, s: styler(false), emit: () => {}, model: 'acp:claude', hold: { token: null, cancelled: false },
    reasoner: async (a) => { asked.push(a); return { ok: true, lines: ['startable now: x'] }; }, traceReason: (r) => traced.push(r) });
  assert.equal(await exec.open(), true);
  const o = await exec({ step: 'x', brief: 'Step x: do it.', attempt: 1 });
  await exec.close();
  assert.deepEqual(asked, [{ ask: 'next' }], 'the reasoner was asked once, with the relayed args');
  const replies = seamRef.of('reply');
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0], { op: 'reply', jobId: 'job-1', id: 'q1', token: 'tok-1', lines: ['startable now: x'] }, 'the reply carries the prompt\'s own token');
  assert.deepEqual(traced, [{ step: 'x', ask: 'next', ok: true }]);
  assert.equal(o.error, null);
  assert.deepEqual(o.events.filter((e) => e.kind === 'command').map((e) => e.line), ['npm test'], 'the reason question is no step line');
  assert.ok(!o.events.some((e) => /reason/.test(String(e.tool ?? e.kind))), JSON.stringify(o.events));

  // A reasoner that throws is answered as a failure, not left unanswered.
  const dir2 = fixture();
  let seam2 = null;
  const plays2 = { x: [(on) => reasonPlay(() => seam2, 'q2', { ask: 'why', about: 'x' })(on)] };
  seam2 = jobSeam(plays2, { stepOf: () => 'x' });
  const exec2 = makeJobExecutor({ deps: { scarloopHome: tempHome(), env: cleanEnv(), stepJob: seam2.stepJob }, folder: dir2, steps, cfg, s: styler(false), emit: () => {}, model: 'acp:claude', hold: { token: null, cancelled: false },
    reasoner: async () => { throw new Error('boom'); } });
  await exec2.open();
  await exec2({ step: 'x', brief: 'Step x: do it.', attempt: 1 });
  await exec2.close();
  assert.deepEqual(seam2.of('reply').map((r) => r.lines), [['the reasoner failed: boom']]);

  // A whole run (runPlan, the real runner's reason): the trace has a `reason` line for the step that asked.
  const dir3 = fixture();
  const home = tempHome();
  harnessClaude(home);
  let seam3 = null;
  const base = BUGFIX_PLAYS(dir3);
  seam3 = jobSeam({ ...base, 'bf.red': [(on) => reasonPlay(() => seam3, 'q3', { ask: 'next' })(on), ...base['bf.red']] });
  // The per-step path: the fake agent picks its script by the step id in the prompt, which a batch prompt does not
  // carry.
  const r = await main(['steps', ...GO, '--folder', dir3], depsFor(dir3, { scarloopHome: home, stepJob: seam3.stepJob, env: cleanEnv({ SCARLOOP_STEPS_BATCH: 'off' }) }));
  const reply3 = seam3.of('reply');
  assert.equal(reply3.length, 1, r.stdout + r.stderr);
  assert.equal(reply3[0].id, 'q3');
  assert.equal(reply3[0].token, 'tok-1', 'the first prompt\'s token');
  assert.ok(Array.isArray(reply3[0].lines) && reply3[0].lines.every((l) => typeof l === 'string'));
  const stepsDir = join(home, 'data', 'steps');
  const runs = readdirSync(stepsDir).filter((d) => existsSync(join(stepsDir, d, 'trace.jsonl')));
  assert.equal(runs.length, 1, JSON.stringify(runs));
  const trace = readFileSync(join(stepsDir, runs[0], 'trace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const reasons = trace.filter((x) => x.type === 'reason');
  assert.equal(reasons.length, 1, JSON.stringify(trace));
  assert.equal(reasons[0].step, 'bf.red');
  assert.equal(reasons[0].ask, 'next');
  assert.equal(typeof reasons[0].ok, 'boolean');
});

// "any task" through the held session ----
const ANY_WORDS = 'write a short poem about this folder into poem.txt';
/** Facts that fit no procedure and no project kind (no class: the rules say NO PROCEDURE). */
const NONE = () => ({ v: 1, class: null, has: [], lacks: [], wants: [] });
const noneWriter = () => { const w = { seen: [], calls: 0, usage: {}, write: async (r) => { w.calls += 1; w.seen.push(r); return NONE(); } }; return w; };

test('JOB8 (U12a): words that fit nothing, --go, steps harness claude: ONE open, ONE prompt carrying "Task: <words>", ONE close; the any-task line is printed', async () => {
  const dir = fixture();
  const seam = jobSeam({ task: [(on) => { writeFileSync(join(dir, 'poem.txt'), 'a folder, quiet\n'); on({ type: 'tick' }); }] }, { stepOf: () => 'task' });
  const deps = depsFor(dir, { stepJob: seam.stepJob, env: cleanEnv({ SCARLOOP_STEPS_HARNESS: 'claude' }), stepsWriter: async () => noneWriter() });
  const r = await main(['steps', ANY_WORDS, '--folder', dir, '--go'], deps);
  const text = r.stdout + r.stderr;
  assert.ok(text.includes(NO_PROCEDURE_OFFER), 'the words fit no procedure: ' + text);
  assert.ok(r.stdout.includes(ANY_TASK_LINE), 'the any-task line is printed: ' + text);
  assert.equal(seam.of('open').length, 1, text);
  assert.equal(seam.of('prompt').length, 1, 'the words run as ONE plain step');
  const p = seam.of('prompt')[0];
  assert.ok(p.text.includes('Task: ' + ANY_WORDS), p.text);
  assert.match(p.text, /You are doing this task in the folder you were opened in\. Do it fully, then stop\./);
  assert.match(p.text, /test command is `npm test` \(found by code\)/, 'the folder\'s test command, found by code');
  assert.ok(p.text.startsWith(JOB_PREFACE), 'a job prompt starts with the preface');
  assert.equal(seam.of('close').length, 1);
  assert.equal(seam.ops.at(-1).op, 'close');
  assert.ok(r.stdout.indexOf(ANY_TASK_LINE) < r.stdout.indexOf('harness: Claude\'s own'), 'the any-task line comes first');
  assert.match(r.stdout, /changed: poem\.txt/);
  assert.equal(r.code, 0, text);
});

test('JOB9 (U12a): the same words without --go never open a job (today\'s no-procedure offer only); under the scarloop harness --go runs nothing either', async () => {
  const dir = fixture();
  const seam = jobSeam({});
  const r = await main(['steps', ANY_WORDS, '--folder', dir], depsFor(dir, { stepJob: seam.stepJob, env: cleanEnv({ SCARLOOP_STEPS_HARNESS: 'claude' }), stepsWriter: async () => noneWriter() }));
  assert.ok((r.stdout + r.stderr).includes(NO_PROCEDURE_OFFER), r.stdout + r.stderr);
  assert.equal(seam.ops.length, 0, 'no job op was sent');
  assert.ok(!r.stdout.includes(ANY_TASK_LINE));
  const seam2 = jobSeam({});
  const r2 = await main(['steps', ANY_WORDS, '--folder', dir, '--go'], depsFor(dir, { stepJob: seam2.stepJob, stepsWriter: async () => noneWriter() }));
  assert.equal(seam2.ops.length, 0, 'the scarloop harness (default): unchanged, nothing opened');
  assert.ok(!r2.stdout.includes(ANY_TASK_LINE));
});

test('JOB10: --plain --go runs the words as ONE step with NO model turn to classify them (a task is never widened into a plan)', async () => {
  const dir = fixture();
  const seam = jobSeam({ task: [(on) => { writeFileSync(join(dir, 'health.txt'), 'ok\n'); on({ type: 'tick' }); }] }, { stepOf: () => 'task' });
  let writerCalls = 0;
  const deps = depsFor(dir, { stepJob: seam.stepJob, env: cleanEnv({ SCARLOOP_STEPS_HARNESS: 'claude' }), stepsWriter: async () => { writerCalls += 1; return noneWriter(); } });
  const r = await main(['steps', 'add a health route', '--folder', dir, '--go', '--plain'], deps);
  const text = r.stdout + r.stderr;
  assert.equal(writerCalls, 0, 'no classification turn was asked of the model: ' + text);
  assert.ok(r.stdout.includes(ANY_TASK_LINE), text);
  assert.equal(seam.of('open').length, 1);
  assert.equal(seam.of('prompt').length, 1);
  assert.ok(seam.of('prompt')[0].text.includes('Task: add a health route'), seam.of('prompt')[0].text);
  assert.equal(seam.of('close').length, 1);
  assert.equal(r.code, 0, text);
  const noGo = await main(['steps', 'add a health route', '--folder', dir, '--plain'], deps);
  assert.notEqual(noGo.code, 0, '--plain without --go is refused');
});

// ----: one prompt per procedure (StepRunner batch mode) on Claude's own harness ---- The ss.isolation project path of
// PGO1 (test/steps-project-go.test.mjs), with its two --slot flags.
const PROJECT_FACTS = '{"v":1,"project":"tenant api","kinds":["software-service"],"has":[],"lacks":[]}';
const INIT_SQL = 'CREATE TABLE appointments (\n  id uuid PRIMARY KEY,\n  workspace_id uuid NOT NULL,\n  starts_at timestamp\n);\nCREATE TABLE notes (id int);\n';
const SLOTS = ['--slot', 'table=appointments', '--slot', 'tenant_column=workspace_id'];
const ISO_TEST = 'test/tenant-isolation-appointments.test.mjs';
const ISO_MIG = 'db/migrations/002_rls_appointments.sql';
const MIG_TEXT = 'ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;\nALTER TABLE appointments FORCE ROW LEVEL SECURITY;\nCREATE POLICY tenant ON appointments USING (workspace_id = current_setting(\'app.ws\'));\n';
const MIG_BROKEN = 'ALTER TABLE appointments FORCE ROW LEVEL SECURITY;\nCREATE POLICY tenant ON appointments USING (workspace_id = current_setting(\'app.ws\'));\n';
function slotFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'steps-job-iso-'));
  const files = {
    'db/migrations/001_init.sql': INIT_SQL,
    'package.json': JSON.stringify({ name: 'tenant-api', type: 'module', scripts: { test: 'node --test', migrate: 'node migrate.mjs' } }),
    'test/a.test.mjs': "import test from 'node:test';\ntest('a', () => {});\n",
  };
  for (const [n, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), t); }
  return dir;
}
/** A file Claude writes itself, then the tick that records it before whatever follows. */
const writes = (dir, path, text) => (on) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); on({ type: 'tick' }); };
/** A scarloop_scratch_test call as U10b streams it: the proven db.scratch_test line with its verdict. */
const scratch = (verdict) => (on) => {
  on({ type: 'step', tool: 'db.scratch_test', state: 'VERIFIED', label: 'npm test', exitCode: verdict === 'passed' ? 0 : 1, scratch: verdict, tail: verdict === 'passed' ? NODE_PASS : NODE_FAIL });
  on({ type: 'tick' });
};
const ISO_PLAYS = (dir) => ({
  'ssp.isolation.red': [writes(dir, ISO_TEST, "import test from 'node:test';\ntest('isolation', () => {});\n"), scratch('failed')],
  'ssp.isolation.policy': [writes(dir, ISO_MIG, MIG_TEXT)],
  'ssp.isolation.green': [scratch('passed')],
  'ssp.isolation.guard': [writes(dir, ISO_MIG, MIG_BROKEN), scratch('failed'), writes(dir, ISO_MIG, MIG_TEXT), scratch('passed')],
});
/** The batch prompt starts at "Step 1 of"; a single step's brief names its step as "Step <id>:". */
const isoStepOf = (text) => (text.includes('Step 1 of') ? 'batch' : /Step (\S+?):/.exec(text)?.[1] ?? null);
const isoGo = (dir, seam, env = {}) => main(['steps', '--facts', PROJECT_FACTS, '--folder', dir, '--go', '--no-ask', ...SLOTS, '--step', 'ss.isolation'],
  depsFor(dir, { stepJob: seam.stepJob, planBlocks: false, env: cleanEnv({ SCARLOOP_STEPS_HARNESS: 'claude', ...env }) }));

test('JOB11 (U13): steps harness claude, a step procedure: ONE prompt covers red..guard; apply is still refused for no yes', async () => {
  const dir = slotFixture();
  const p = ISO_PLAYS(dir);
  const seam = jobSeam({ batch: [...p['ssp.isolation.red'], ...p['ssp.isolation.policy'], ...p['ssp.isolation.green'], ...p['ssp.isolation.guard']] }, { stepOf: isoStepOf });
  const r = await isoGo(dir, seam);
  const text = r.stdout + r.stderr;
  const prompts = seam.of('prompt');
  assert.equal(prompts.filter((x) => x.text.includes('Step 1 of')).length, 1, 'one batch prompt: ' + text.slice(-3000));
  assert.equal(prompts.length, 1, 'no other prompt: red..guard came from the batch and apply never started');
  assert.ok(!prompts[0].text.includes('Step 5 of'), 'apply (person yes) is not in the batch');
  assert.match(r.stdout, /judged from the batch prompt \(no new run\)/);
  assert.equal((r.stdout.match(/judged from the batch prompt/g) ?? []).length, 3, 'policy, green and guard were judged from the batch');
  assert.match(r.stdout, /ssp\.isolation\.apply did not start: apply the migration to your real database/);
  assert.match(r.stdout, /denied by the person \(or no terminal\)/);
  assert.equal(seam.of('open').length, 1);
  assert.equal(seam.of('close').length, 1);
});

test('JOB12 (U13): SCARLOOP_STEPS_BATCH=off: the same job sends one prompt per step', async () => {
  const dir = slotFixture();
  const seam = jobSeam(ISO_PLAYS(dir), { stepOf: isoStepOf });
  const r = await isoGo(dir, seam, { SCARLOOP_STEPS_BATCH: 'off' });
  const prompts = seam.of('prompt');
  assert.equal(prompts.filter((x) => x.text.includes('Step 1 of')).length, 0, 'no batch prompt: ' + (r.stdout + r.stderr).slice(-3000));
  assert.deepEqual(prompts.map((x) => isoStepOf(x.text)), ['ssp.isolation.red', 'ssp.isolation.policy', 'ssp.isolation.green', 'ssp.isolation.guard'], 'one prompt per step');
  assert.doesNotMatch(r.stdout, /judged from the batch prompt/);
  assert.match(r.stdout, /ssp\.isolation\.apply did not start/);
});

test('JOB13 (U13): a plain step prints Claude\'s own token count when its result carries one', async () => {
  const dir = fixture();
  const seam = jobSeam({ task: [(on) => { writeFileSync(join(dir, 'health.txt'), 'ok\n'); on({ type: 'tick' }); }] }, { stepOf: () => 'task' });
  const deps = depsFor(dir, { stepJob: seam.stepJob, env: cleanEnv({ SCARLOOP_STEPS_HARNESS: 'claude' }), stepsWriter: async () => noneWriter() });
  const r = await main(['steps', 'add a health route', '--folder', dir, '--go', '--plain'], deps);
  assert.equal(seam.of('prompt').length, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /tokens \(Claude's own count\): input 10 · cache read 0 · cache write 0 · output 20 · weighted ≈ 110/);
  assert.doesNotMatch(r.stdout, /tokens: not reported/);
});
